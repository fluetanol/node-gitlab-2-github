import settings from '../settings';
import { GithubSettings } from './settings';
import * as utils from './utils';
import * as fs from 'fs';
import { Octokit as GitHubApi, RestEndpointMethodTypes } from '@octokit/rest';
import { Endpoints } from '@octokit/types';
import {
  GitLabCommit,
  GitLabDiscussion,
  GitLabDiscussionNote,
  GitlabHelper,
  GitLabIssue,
  GitLabMergeRequest,
  GitLabMergeRequestDiffRefs,
  GitLabNote,
  GitLabUser,
} from './gitlabHelper';

type IssuesListForRepoResponseData =
  Endpoints['GET /repos/{owner}/{repo}/issues']['response']['data'];
type PullsListResponseData =
  Endpoints['GET /repos/{owner}/{repo}/pulls']['response']['data'];

type GitHubIssue = IssuesListForRepoResponseData[0];
type GitHubPullRequest = PullsListResponseData[0];

const gitHubLocation = 'https://github.com';
const degradedMigrationLabel = 'degraded migration';
const inaccurateMigrationLabel = 'inaccurate migration';
const temporaryBranchPrefix = 'gitlab2github/mr';

type DiffRefAvailability =
  | 'both_present'
  | 'head_only'
  | 'base_only'
  | 'both_missing';

type PullRequestMigrationMode =
  | 'standard'
  | 'accurate'
  | 'degraded'
  | 'inaccurate';

type PullRequestMigrationOutcome =
  | 'pending'
  | 'pull_request'
  | 'issue'
  | 'skipped'
  | 'failed';

interface PullRequestMigrationContext {
  startedAt: string;
  mode: PullRequestMigrationMode;
  outcome: PullRequestMigrationOutcome;
  availability: DiffRefAvailability;
  baseSha: string | null;
  headSha: string | null;
  baseBranch: string;
  headBranch: string;
  labels: string[];
  warnings: string[];
  temporaryBranches: string[];
  deletedTemporaryBranches: string[];
  failedTemporaryBranches: string[];
  pullRequestNumber?: number;
  issueNumber?: number | null;
}

// Source for regex: https://stackoverflow.com/a/30281147
const usernameRegex = new RegExp('\\B@([a-z0-9](?:-(?=[a-z0-9])|[a-z0-9]){0,38}(?<=[a-z0-9]))', 'gi')

interface CommentImport {
  created_at?: string;
  body: string;
}

interface IssueImport {
  title: string;
  body: string;
  closed: boolean;
  assignee?: string;
  created_at?: string;
  updated_at?: string;
  closed_at?: string;
  milestone?: number;
  labels?: string[];
}

export interface MilestoneImport {
  id: number; // GitHub internal identifier
  iid: number; // GitLab external number
  title: string;
  description: string;
  state: string;
  due_date?: string;
}

export interface SimpleLabel {
  name: string;
  color: string;
  description: string;
}

export interface SimpleMilestone {
  number: number;
  title: string;
}

export class GithubHelper {
  githubApi: GitHubApi;
  githubUrl: string;
  githubOwner: string;
  githubOwnerIsOrg: boolean;
  githubToken: string;
  githubTokenOwner: string;
  githubRepo: string;
  githubTimeout?: number;
  gitlabHelper: GitlabHelper;
  repoId?: number;
  delayInMs: number;
  useIssuesForAllMergeRequests: boolean;
  milestoneMap?: Map<number, SimpleMilestone>;
  users: Set<string>;
  members: Set<string>;
  pullRequestMigrationContexts: Map<number, PullRequestMigrationContext>;

  constructor(
    githubApi: GitHubApi,
    githubSettings: GithubSettings,
    gitlabHelper: GitlabHelper,
    useIssuesForAllMergeRequests: boolean
  ) {
    this.githubApi = githubApi;
    this.githubUrl = githubSettings.baseUrl
      ? githubSettings.baseUrl
      : gitHubLocation;
    this.githubOwner = githubSettings.owner;
    this.githubOwnerIsOrg = githubSettings.ownerIsOrg ?? false;
    this.githubToken = githubSettings.token;
    this.githubTokenOwner = githubSettings.token_owner;
    this.githubRepo = githubSettings.repo;
    this.githubTimeout = githubSettings.timeout;
    this.gitlabHelper = gitlabHelper;
    this.delayInMs = 2000;
    this.useIssuesForAllMergeRequests = useIssuesForAllMergeRequests;
    this.users = new Set<string>();
    this.pullRequestMigrationContexts = new Map<number, PullRequestMigrationContext>();

    this.members = new Set<string>();

    if (this.githubOwnerIsOrg) {
      githubApi.orgs.listMembers(  {
        org: this.githubOwner,
      }).then(members => {
        for (let member of members.data) {
          this.members.add(member.login);
        }
      }).catch(err => {
        console.error(`Failed to fetch organization members: ${err}`);
      });
    }
  }

  /*
   ******************************************************************************
   ******************************** GET METHODS *********************************
   ******************************************************************************
   */

  /**
   * Store the new repo id
   */
  async registerRepoId() {
    try {
      await utils.sleep(this.delayInMs);
      let result = await this.githubApi.repos.get({
        owner: this.githubOwner,
        repo: this.githubRepo,
      });

      this.repoId = result.data.id;
    } catch (err) {
      console.error('Could not access GitHub repo');
      console.error(err);
      process.exit(1);
    }
  }

  // ----------------------------------------------------------------------------

  /**
   * Get a list of all GitHub milestones currently in new repo
   */
  async getAllGithubMilestones(): Promise<SimpleMilestone[]> {
    try {
      let allMilestones: SimpleMilestone[] = [];
      let page = 1;
      const perPage = 100;

      while (true) {
        await utils.sleep(this.delayInMs);
        const result = await this.githubApi.issues.listMilestones({
          owner: this.githubOwner,
          repo: this.githubRepo,
          state: 'all',
          per_page: perPage,
          page,
        });

        if (result.data.length === 0) break;

        allMilestones = allMilestones.concat(
          result.data.map(x => ({ number: x.number, title: x.title })),
        );

        if (result.data.length < perPage) break;
        page++;
      }

      return allMilestones;
    } catch (err) {
      console.error('Could not access all GitHub milestones');
      console.error(err);
      process.exit(1);
    }
  }

  // ----------------------------------------------------------------------------

  /**
   * Get a list of all the current GitHub issues.
   * This uses a while loop to make sure that each page of issues is received.
   */
  async getAllGithubIssues() {
    let allIssues: IssuesListForRepoResponseData = [];
    let page = 1;
    const perPage = 100;

    while (true) {
      await utils.sleep(this.delayInMs);
      // get a paginated list of issues
      const issues = await this.githubApi.issues.listForRepo({
        owner: this.githubOwner,
        repo: this.githubRepo,
        state: 'all',
        // Remove label filter to get ALL issues for proper duplicate detection
        // labels: 'gitlab merge request',
        per_page: perPage,
        page: page,
      });

      // if this page has zero issues then we are done!
      if (issues.data.length === 0) break;

      // join this list of issues with the master list
      allIssues = allIssues.concat(issues.data);

      // if there are strictly less issues on this page than the maximum number per page
      // then we can be sure that this is all the issues. No use querying again.
      if (issues.data.length < perPage) break;

      // query for the next page of issues next iteration
      page++;
    }

    return allIssues;
  }

  // ----------------------------------------------------------------------------

  /**
   * Get a list of all GitHub label names currently in new repo
   */
  async getAllGithubLabelNames() {
    try {
      await utils.sleep(this.delayInMs);
      // get an array of GitHub labels for the new repo
      let result = await this.githubApi.issues.listLabelsForRepo({
        owner: this.githubOwner,
        repo: this.githubRepo,
      });

      // extract the label name and put into a new array
      let labels = result.data.map(x => x.name);

      return labels;
    } catch (err) {
      console.error('Could not access all GitHub label names');
      console.error(err);
      process.exit(1);
    }
  }

  // ----------------------------------------------------------------------------

  /**
   * Gets a release by tag name
   * @param tag {string} - the tag name to search a release for
   * @returns
   */
  async getReleaseByTag(tag: string) {
    try {
      await utils.sleep(this.delayInMs);
      // get an existing release by tag name in github
      let result = await this.githubApi.repos.getReleaseByTag({
        owner: this.githubOwner,
        repo: this.githubRepo,
        tag: tag,
      });

      return result;
    } catch (err) {
      console.error('No existing release for this tag on github');
      return null;
    }
  }

  // ----------------------------------------------------------------------------

  /**
   * Creates a new release on github
   * @param tag_name {string} - the tag name
   * @param name {string} - title of the release
   * @param body {string} - description for the release
   */
  async createRelease(tag_name: string, name: string, body: string) {
    try {
      await utils.sleep(this.delayInMs);
      // get an array of GitHub labels for the new repo
      let result = await this.githubApi.repos.createRelease({
        owner: this.githubOwner,
        repo: this.githubRepo,
        tag_name,
        name,
        body,
      });

      return result;
    } catch (err) {
      console.error('Could not create release on github');
      console.error(err);
      return null;
    }
  }

  // ----------------------------------------------------------------------------

  /**
   * Get a list of all the current GitHub pull requests.
   * This uses a while loop to make sure that each page of issues is received.
   */
  async getAllGithubPullRequests() {
    let allPullRequests: PullsListResponseData = [];
    let page = 1;
    const perPage = 100;

    while (true) {
      await utils.sleep(this.delayInMs);
      // get a paginated list of pull requests
      const pullRequests = await this.githubApi.pulls.list({
        owner: this.githubOwner,
        repo: this.githubRepo,
        state: 'all',
        per_page: perPage,
        page: page,
      });

      // if this page has zero PRs then we are done!
      if (pullRequests.data.length === 0) break;

      // join this list of PRs with the master list
      allPullRequests = allPullRequests.concat(pullRequests.data);

      // if there are strictly less PRs on this page than the maximum number per page
      // then we can be sure that this is all the PRs. No use querying again.
      if (pullRequests.data.length < perPage) break;

      // query for the next page of PRs next iteration
      page++;
    }

    return allPullRequests;
  }

  // ----------------------------------------------------------------------------

  /*
   ******************************************************************************
   ******************************** POST METHODS ********************************
   ******************************************************************************
   */
  userIsCreator(author: GitLabUser) {
    this.users.add(author.username as string);
    return (
      author &&
      ((settings.usermap &&
        settings.usermap[author.username as string] ===
          settings.github.token_owner) ||
        author.username === settings.github.token_owner)
    );
  }

  /**
   * Update the description of the repository on GitHub.
   * Replaces newlines and tabs with spaces. No attempt is made to remove e.g. Markdown
   * links or other special formatting.
   */
  async updateRepositoryDescription(description: string) {
    let props: RestEndpointMethodTypes['repos']['update']['parameters'] = {
      owner: this.githubOwner,
      repo: this.githubRepo,
      description: description?.replace(/\s+/g, ' ') || '',
    };
    return this.githubApi.repos.update(props);
  }

  /**
   * TODO description
   * @param milestones All GitHub milestones
   * @param issue The GitLab issue object
   */
  async createIssue(issue: GitLabIssue) {
    let bodyConverted = await this.convertIssuesAndComments(
      issue.description ?? '',
      issue,
      !this.userIsCreator(issue.author) || !issue.description,
      true,
      true,
    );

    let props: RestEndpointMethodTypes['issues']['create']['parameters'] = {
      owner: this.githubOwner,
      repo: this.githubRepo,
      title: issue.title ? issue.title.trim() : '',
      body: bodyConverted,
    };

    props.assignees = this.convertAssignees(issue);
    props.milestone = this.convertMilestone(issue);
    props.labels = this.convertLabels(issue);

    await utils.sleep(this.delayInMs);

    if (settings.dryRun) return Promise.resolve({ data: issue });

    return this.githubApi.issues.create(props);
  }

  /**
   * Converts GitLab assignees to GitHub usernames, using settings.usermap
   */
  convertAssignees(item: GitLabIssue | GitLabMergeRequest): string[] {
    if (!item.assignees) return [];
    let assignees: string[] = [];
    for (let assignee of item.assignees) {
      let username: string = assignee.username as string;
      this.users.add(username);
      if (username === settings.github.username) {
        assignees.push(settings.github.username);
      } else if (settings.usermap && settings.usermap[username]) {
        let gitHubUsername = settings.usermap[username];
        if (this.members.has(gitHubUsername)) {
          assignees.push(gitHubUsername);
        }
        else {
          console.log(`Cannot assign assignee: User ${gitHubUsername} is not a member of ${this.githubOwner}`);
        }
      }
    }

    return assignees;
  }

  /**
   * Returns the GitHub milestone id for a milestone GitLab property of an issue or MR
   *
   * Note that this requires milestoneMap to be built, either during migration
   * or read from GitHub using registerMilestoneMap()
   */
  convertMilestone(item: GitLabIssue | GitLabMergeRequest): number | undefined {
    if (!this.milestoneMap) throw Error('this.milestoneMap not initialised');
    if (!item.milestone) return undefined;

    for (let m of this.milestoneMap.values())
      if (m.title == item.milestone.title) return m.number;

    return undefined;
  }

  /**
   * Converts GitLab labels to GitHub labels.
   *
   * This also adds "has attachment" if the issue links to data.
   */
  convertLabels(item: GitLabIssue | GitLabMergeRequest): string[] {
    let labels: string[] = [];
    if (item.labels) {
      labels = item.labels.filter(l => {
        if (item.state !== 'closed') return true;

        let lower = l.toLowerCase();
        // ignore any labels that should have been removed when the issue was closed
        return lower !== 'doing' && lower !== 'to do';
      });
      if (settings.conversion.useLowerCaseLabels) {
        labels = labels.map((el: string) => el.toLowerCase());
      }
    }

    // If the item's description contains a url that contains "/uploads/",
    // it is likely to have an attachment
    if (
      item.description &&
      item.description.indexOf('/uploads/') > -1 &&
      !settings.s3
    ) {
      labels.push('has attachment');
    }

    // Differentiate between issue and merge request
    // Note that it needs to apply to placeholders as well
    if ('merge_requests_count' in item) {
      labels.push('gitlab issue');
    } else {
      labels.push('gitlab merge request');
    }

    if (item.state === 'merged') {
      labels.push('merged');
    }

    return labels;
  }

  /**
   * Uses the preview issue import API to set creation date on issues and comments.
   * Also it does not notify assignees.
   *
   * See https://gist.github.com/jonmagic/5282384165e0f86ef105
   * @param milestones All GitHub milestones
   * @param issue The GitLab issue object
   */
  async importIssueAndComments(issue: GitLabIssue) {
    let bodyConverted = issue.isPlaceholder
      ? issue.description ?? ''
      : await this.convertIssuesAndComments(
          issue.description ?? '',
          issue,
          !this.userIsCreator(issue.author) || !issue.description,
          true,
          true,
        );

    let props: IssueImport = {
      title: issue.title ? issue.title.trim() : '',
      body: bodyConverted,
      created_at: issue.created_at,
      updated_at: issue.updated_at,
      closed: issue.state === 'closed',
    };

    if (issue.state === 'closed' && issue.closed_at) {
      props.closed_at = issue.closed_at;
    }

    let assignees = this.convertAssignees(issue);
    props.assignee = assignees.length == 1 ? assignees[0] : undefined;
    props.milestone = this.convertMilestone(issue);
    props.labels = this.convertLabels(issue);

    if (settings.dryRun) return Promise.resolve({ data: issue });

    //
    // Issue comments
    //

    console.log('\tMigrating issue comments...');

    let comments: CommentImport[] = [];

    if (issue.isPlaceholder) {
      console.log(
        '\t...this is a placeholder issue, no comments are migrated.'
      );
    } else {
      let notes = await this.gitlabHelper.getIssueNotes(issue.iid);
      comments = await this.processNotesIntoComments(notes);
    }

    const issue_number = await this.requestImportIssue(props, comments);

    if (assignees.length > 1 && issue_number) {
      if (assignees.length > 10) {
        console.error(
          `Cannot add more than 10 assignees to GitHub issue #${issue_number}.`
        );
      } else {
        console.log(
          `Importing ${assignees.length} assignees for GitHub issue #${issue_number}`
        );
      }
      this.githubApi.issues.addAssignees({
        owner: this.githubOwner,
        repo: this.githubRepo,
        issue_number: issue_number,
        assignees: assignees,
      });
    }
  }

  /**
   *
   * @param notes
   * @returns Comments ready for requestImportIssue()
   */
  async processNotesIntoComments(
    notes: GitLabNote[]
  ): Promise<CommentImport[]> {
    if (!notes || !notes.length) {
      console.log(`\t...no comments available, nothing to migrate.`);
      return [];
    }

    let comments: CommentImport[] = [];

    // sort notes in ascending order of when they were created (by id)
    notes = notes.sort((a, b) => a.id - b.id);

    let nrOfMigratedNotes = 0;
    for (let note of notes) {
      if (this.checkIfNoteCanBeSkipped(note.body)) continue;

      this.users.add(note.author.username);
      let userIsPoster =
        (settings.usermap &&
          settings.usermap[note.author.username] ===
            settings.github.token_owner) ||
        note.author.username === settings.github.token_owner;

      comments.push({
        created_at: note.created_at,
        body: await this.convertIssuesAndComments(
          note.body,
          note,
          !userIsPoster || !note.body
        ),
      });

      nrOfMigratedNotes++;
    }

    console.log(
      `\t...Done creating comments (migrated ${nrOfMigratedNotes} comments, skipped ${
        notes.length - nrOfMigratedNotes
      } comments)`
    );
    return comments;
  }

  /**
   *
   * @param discussions
   * @returns Comments ready for requestImportIssue()
   */
  async processDiscussionsIntoComments(
    discussions: GitLabDiscussion[]
  ): Promise<CommentImport[]> {
    if (!discussions || !discussions.length) {
      console.log(`\t...no comments available, nothing to migrate.`);
      return [];
    }

    let comments: CommentImport[] = [];

    // sort notes in ascending order of when they were created (by id)
    discussions = discussions.sort((a, b) => Number.parseInt(a.id) - Number.parseInt(b.id));

    let nrOfMigratedNotes = 0;
    let nrOfSkippedNotes = 0;
    for (let discussion of discussions) {
      let discussionComments = [];
      
      for (let note of discussion.notes) {
        if (this.checkIfNoteCanBeSkipped(note.body)) {
          nrOfSkippedNotes++;
          continue;
        }

        let username = note.author.username as string;
        this.users.add(username);
        let userIsPoster =
          (settings.usermap &&
            settings.usermap[username] ===
              settings.github.token_owner) ||
          username === settings.github.token_owner;

        // only add line ref for first note of discussion
        const add_line_ref = discussion.notes.indexOf(note) === 0;

        discussionComments.push({
          created_at: note.created_at,
          body: await this.convertIssuesAndComments(
            note.body,
            note,
            !userIsPoster || !note.body,
            add_line_ref,
          ),
        });

        nrOfMigratedNotes++;
      }

      // Combine notes for discussion into one comment
      if (discussionComments.length == 1) {
        comments.push(discussionComments[0]);
      }
      else if (discussionComments.length > 1) {
        let combinedBody = '**Discussion in GitLab:**\n\n';
        let first_created_at = discussionComments[0].created_at;
        
        combinedBody += discussionComments.map(comment => comment.body).join('\n\n');

        comments.push({
          created_at: first_created_at,
          body: combinedBody,
        });
      }
    }

    console.log(
      `\t...Done creating discussion comments (migrated ${nrOfMigratedNotes} comments, skipped ${
        nrOfSkippedNotes
      } comments)`
    );
    return comments;
  }

  /**
   * Calls the preview API for issue importing
   *
   * @param issue Props for the issue
   * @param comments Comments
   * @returns GitHub issue number or null if import failed
   */
  async requestImportIssue(
    issue: IssueImport,
    comments: CommentImport[]
  ): Promise<number | null> {
    // see: https://github.com/orgs/community/discussions/27190
    if (issue.body.length > 65536) {
      throw `${issue.title} has a body longer than 65536 characters. Please shorten it.`;
    }
    // create the GitHub issue from the GitLab issue
    let pending = await this.githubApi.request(
      `POST /repos/${settings.github.owner}/${settings.github.repo}/import/issues`,
      {
        issue: issue,
        comments: comments,
      }
    );

    let result = null;
    while (true) {
      await utils.sleep(this.delayInMs);
      result = await this.githubApi.request(
        `GET /repos/${settings.github.owner}/${settings.github.repo}/import/issues/${pending.data.id}`
      );
      if (
        result.data.status === 'imported' ||
        result.data.status === 'failed'
      ) {
        break;
      }
    }
    if (result.data.status === 'failed') {
      console.log('\tFAILED: ');
      console.log(result);
      console.log('\tERRORS:');
      console.log(result.data.errors);
      return null;
    }

    let issue_number = result.data.issue_url.split('/').splice(-1)[0];
    return issue_number;
  }

  // ----------------------------------------------------------------------------

  /**
   * TODO description
   */
  async createIssueComments(githubIssue: GitHubIssue, issue: GitLabIssue) {
    console.log('\tMigrating issue comments...');

    // retrieve any notes/comments associated with this issue
    if (issue.isPlaceholder) {
      console.log(
        '\t...this is a placeholder issue, no comments are migrated.'
      );
      return;
    }

    let notes = await this.gitlabHelper.getIssueNotes(issue.iid);

    // if there are no notes, then there is nothing to do!
    if (notes.length === 0) {
      console.log(`\t...no issue comments available, nothing to migrate.`);
      return;
    }

    // sort notes in ascending order of when they were created (by id)
    notes = notes.sort((a, b) => a.id - b.id);

    let nrOfMigratedNotes = 0;
    for (let note of notes) {
      const gotMigrated = await this.processNote(note, githubIssue);
      if (gotMigrated) nrOfMigratedNotes++;
    }

    console.log(
      `\t...Done creating issue comments (migrated ${nrOfMigratedNotes} comments, skipped ${
        notes.length - nrOfMigratedNotes
      } comments)`
    );
  }

  // ----------------------------------------------------------------------------

  /**
   * This function checks if a note needs to be processed or if it can be skipped.
   * A note can be skipped if it contains predefined terms (like 'Status changed to...')
   * or if it contains any value from settings.skipMatchingComments ->
   * Note that this is case insensitive!
   *
   */
  checkIfNoteCanBeSkipped(noteBody: string) {
    const stateChange =
      (/Status changed to .*/i.test(noteBody) &&
        !/Status changed to closed by commit.*/i.test(noteBody)) ||
      /^changed milestone to .*/i.test(noteBody) ||
      /^Milestone changed to .*/i.test(noteBody) ||
      /^(Re)*assigned to /i.test(noteBody) ||
      /^added .* labels/i.test(noteBody) ||
      /^Added ~.* label/i.test(noteBody) ||
      /^removed ~.* label/i.test(noteBody) ||
      /^mentioned in issue #\d+.*/i.test(noteBody) ||
      // /^marked this issue as related to #\d+/i.test(noteBody) ||
      /^mentioned in merge request !\d+/i.test(noteBody) ||
      /^changed the description.*/i.test(noteBody) ||
      /^changed title from.*to.*/i.test(noteBody);

    const matchingComment = settings.skipMatchingComments.reduce(
      (a, b) => a || new RegExp(b, 'i').test(noteBody),
      false
    );

    return stateChange || matchingComment;
  }

  // ----------------------------------------------------------------------------

  /*
   * Processes the current note.
   * This means, it either creates a comment in the github issue, or it gets skipped.
   * Return false when it got skipped, otherwise true.
   */
  async processNote(
    note: GitLabNote | GitLabDiscussionNote,
    githubIssue: Pick<GitHubIssue | GitHubPullRequest, 'number'>
  ) {
    if (this.checkIfNoteCanBeSkipped(note.body)) return false;

    let bodyConverted = await this.convertIssuesAndComments(note.body, note);

    await utils.sleep(this.delayInMs);

    if (settings.dryRun) return true;

    await this.githubApi.issues
      .createComment({
        owner: this.githubOwner,
        repo: this.githubRepo,
        issue_number: githubIssue.number,
        body: bodyConverted,
      })
      .catch(x => {
        console.error('could not create GitHub issue comment!');
        console.error(x);
        process.exit(1);
      });
    return true;
  }

  // ----------------------------------------------------------------------------

  /**
   * Update the issue state (i.e., closed or open).
   */
  async updateIssueState(githubIssue: GitHubIssue, issue: GitLabIssue) {
    // default state is open so we don't have to update if the issue is closed.
    if (issue.state !== 'closed' || githubIssue.state === 'closed') return;

    let props: RestEndpointMethodTypes['issues']['update']['parameters'] = {
      owner: this.githubOwner,
      repo: this.githubRepo,
      issue_number: githubIssue.number,
      state: issue.state,
    };

    await utils.sleep(this.delayInMs);

    if (settings.dryRun) return Promise.resolve();

    return await this.githubApi.issues.update(props);
  }

  // ----------------------------------------------------------------------------

  /**
   * Create a GitHub milestone from a GitLab milestone
   * @param milestone GitLab milestone data
   * @return Created milestone data (or void if debugging => nothing created)
   */
  async createMilestone(milestone: MilestoneImport): Promise<SimpleMilestone> {
    // convert from GitLab to GitHub
    let bodyConverted = await this.convertIssuesAndComments(
      milestone.description || '',
      milestone,
      false
    );

    let githubMilestone: RestEndpointMethodTypes['issues']['createMilestone']['parameters'] =
      {
        owner: this.githubOwner,
        repo: this.githubRepo,
        title: milestone.title,
        description: bodyConverted,
        state: milestone.state === 'active' ? 'open' : 'closed',
      };

    if (milestone.due_date) {
      githubMilestone.due_on = milestone.due_date + 'T00:00:00Z';
    }

    await utils.sleep(this.delayInMs);

    if (settings.dryRun) return Promise.resolve({ number: -1, title: 'DEBUG' });

    const created = await this.githubApi.issues.createMilestone(
      githubMilestone
    );

    return { number: created.data.number, title: created.data.title };
  }

  // ----------------------------------------------------------------------------

  /**
   * Create a GitHub label from a GitLab label
   */
  async createLabel(label: SimpleLabel) {
    // convert from GitLab to GitHub
    let githubLabel = {
      owner: this.githubOwner,
      repo: this.githubRepo,
      name: label.name,
      color: label.color.substring(1), // remove leading "#" because gitlab returns it but github wants the color without it
      description: label.description,
    };

    await utils.sleep(this.delayInMs);

    if (settings.dryRun) return Promise.resolve();
    // create the GitHub label
    return await this.githubApi.issues.createLabel(githubLabel);
  }

  // ----------------------------------------------------------------------------

  /**
   * Create a pull request, set its data, and set its comments
   * @param mergeRequest the GitLab merge request that we want to migrate
   */
  async createPullRequestAndComments(
    mergeRequest: GitLabMergeRequest
  ): Promise<void> {
    const context = this.getOrCreatePullRequestMigrationContext(mergeRequest);
    let pullRequestData: any = null;
    let cleanupError: any = null;

    try {
      pullRequestData = await this.createPullRequest(mergeRequest);

      // createPullRequest() returns an issue number if a PR could not be created and
      // an issue was created instead, and settings.useIssueImportAPI is true. In that
      // case comments were already added and the state is already properly set
      if (typeof pullRequestData === 'number' || !pullRequestData) {
        if (context.outcome === 'pending') {
          this.markPullRequestMigrationOutcome(mergeRequest, 'issue');
        }
        return;
      }

      const pullRequest = pullRequestData.data;

      // dryRun returns a GitLab MR shape, which does not have GitHub issue/PR number.
      if (!this.hasIssueNumberAndState(pullRequest)) {
        if (context.outcome === 'pending') {
          this.markPullRequestMigrationOutcome(mergeRequest, 'skipped');
        }
        return;
      }

      context.pullRequestNumber = pullRequest.number;
      this.applyMigrationContextLabels(mergeRequest);
      await this.ensureMigrationLabelsExist(mergeRequest);

      // Add milestones, labels, and other attributes from the Issues API
      await this.updatePullRequestData(pullRequest, mergeRequest);

      // add any comments/nodes associated with this pull request
      await this.createPullRequestComments(pullRequest, mergeRequest);

      // Make sure to close the GitHub pull request if it is closed or merged in GitLab
      await this.updatePullRequestState(pullRequest, mergeRequest);
      this.markPullRequestMigrationOutcome(mergeRequest, 'pull_request');
    } catch (err) {
      this.markPullRequestMigrationOutcome(mergeRequest, 'failed');
      throw err;
    } finally {
      try {
        await this.cleanupTemporaryBranchesForMergeRequest(mergeRequest);
      } catch (err) {
        cleanupError = err;
        this.addMigrationWarning(
          mergeRequest,
          'Temporary branch cleanup failed; check console logs for details.'
        );
      }

      this.appendMergeRequestResultLog(mergeRequest);
      this.clearPullRequestMigrationContext(mergeRequest);

      if (cleanupError) {
        throw cleanupError;
      }
    }
  }

  // ----------------------------------------------------------------------------

  private hasIssueNumberAndState(
    value: unknown
  ): value is Pick<GitHubPullRequest, 'number' | 'state'> {
    return (
      !!value &&
      typeof value === 'object' &&
      'number' in value &&
      'state' in value &&
      'base' in value &&
      'head' in value
    );
  }

  /**
   * Builds a stable in-memory key for migration context tracking.
   */
  private getMergeRequestContextKey(mergeRequest: GitLabMergeRequest): number {
    if (mergeRequest.iid) return mergeRequest.iid;
    if ((mergeRequest as { id?: number }).id) {
      return (mergeRequest as { id: number }).id;
    }
    return -1;
  }

  /**
   * Returns a mutable migration context for a merge request.
   */
  private getOrCreatePullRequestMigrationContext(
    mergeRequest: GitLabMergeRequest
  ): PullRequestMigrationContext {
    const key = this.getMergeRequestContextKey(mergeRequest);
    const existing = this.pullRequestMigrationContexts.get(key);
    if (existing) return existing;

    const context: PullRequestMigrationContext = {
      startedAt: new Date().toISOString(),
      mode: 'standard',
      outcome: 'pending',
      availability: 'both_missing',
      baseSha: null,
      headSha: null,
      baseBranch: mergeRequest.target_branch,
      headBranch: mergeRequest.source_branch,
      labels: [],
      warnings: [],
      temporaryBranches: [],
      deletedTemporaryBranches: [],
      failedTemporaryBranches: [],
    };
    this.pullRequestMigrationContexts.set(key, context);
    return context;
  }

  /**
   * Clears migration context for a merge request.
   */
  private clearPullRequestMigrationContext(mergeRequest: GitLabMergeRequest): void {
    const key = this.getMergeRequestContextKey(mergeRequest);
    this.pullRequestMigrationContexts.delete(key);
  }

  /**
   * Records migration outcome for log export and diagnostics.
   */
  private markPullRequestMigrationOutcome(
    mergeRequest: GitLabMergeRequest,
    outcome: PullRequestMigrationOutcome
  ): void {
    const context = this.getOrCreatePullRequestMigrationContext(mergeRequest);
    context.outcome = outcome;
  }

  /**
   * Adds a warning message to migration context.
   */
  private addMigrationWarning(
    mergeRequest: GitLabMergeRequest,
    warningMessage: string
  ): void {
    const context = this.getOrCreatePullRequestMigrationContext(mergeRequest);
    if (!context.warnings.includes(warningMessage)) {
      context.warnings.push(warningMessage);
    }
  }

  /**
   * Adds a migration label to context, preventing duplicates.
   */
  private addMigrationLabel(
    mergeRequest: GitLabMergeRequest,
    labelName: string
  ): void {
    const context = this.getOrCreatePullRequestMigrationContext(mergeRequest);
    if (!context.labels.includes(labelName)) {
      context.labels.push(labelName);
    }
  }

  /**
   * Registers a temporary branch for cleanup after migration.
   */
  private registerTemporaryBranch(
    mergeRequest: GitLabMergeRequest,
    branchName: string
  ): void {
    const context = this.getOrCreatePullRequestMigrationContext(mergeRequest);
    if (!context.temporaryBranches.includes(branchName)) {
      context.temporaryBranches.push(branchName);
    }
  }

  /**
   * Classifies availability of base/head SHA references.
   */
  private classifyDiffRefAvailability(
    refs: GitLabMergeRequestDiffRefs
  ): DiffRefAvailability {
    if (refs.baseSha && refs.headSha) return 'both_present';
    if (!refs.baseSha && refs.headSha) return 'head_only';
    if (refs.baseSha && !refs.headSha) return 'base_only';
    return 'both_missing';
  }

  /**
   * Creates a deterministic temporary branch name for migration operations.
   */
  private buildTemporaryBranchName(
    mergeRequest: GitLabMergeRequest,
    branchKind: 'base' | 'head',
    sha: string
  ): string {
    const iid = mergeRequest.iid || 'unknown';
    const shortSha = (sha || 'unknown').replace(/[^a-zA-Z0-9]/g, '').substring(0, 12);
    return `${temporaryBranchPrefix}-${iid}-${branchKind}-${shortSha}`;
  }

  /**
   * Returns true for expected API statuses that can trigger fallback.
   */
  private isExpectedFallbackStatus(status?: number): boolean {
    return status === 404 || status === 422;
  }

  /**
   * Throws for API errors that should not be silently downgraded.
   */
  private throwIfUnexpectedApiError(err: any, context: string): void {
    const status = err && typeof err.status === 'number' ? err.status : undefined;
    if (this.isExpectedFallbackStatus(status)) return;

    if (status === 401 || status === 403 || status === 429) {
      console.error(
        `[force-pr] ${context} failed with status ${status}. This is a hard stop (auth/permission/rate-limit).`
      );
      throw err;
    }

    if (status !== undefined) {
      console.error(`[force-pr] ${context} failed with unexpected status ${status}.`);
      throw err;
    }

    console.error(`[force-pr] ${context} failed with an unexpected error.`);
    throw err;
  }

  /**
   * Resolves a result log destination path for MR migration execution.
   */
  private getMergeRequestResultLogPath(): string {
    const mergeRequestLogFile =
      settings.mergeRequests && settings.mergeRequests.logFile
        ? settings.mergeRequests.logFile
        : './merge-requests.json';

    const customResultLogFile =
      settings.mergeRequests &&
      'resultLogFile' in settings.mergeRequests &&
      typeof (settings.mergeRequests as { resultLogFile?: string }).resultLogFile === 'string'
        ? ((settings.mergeRequests as { resultLogFile?: string }).resultLogFile as string)
        : '';

    if (customResultLogFile && customResultLogFile.trim().length > 0) {
      return customResultLogFile;
    }

    return `${mergeRequestLogFile}.results.ndjson`;
  }

  /**
   * Appends one MR migration result entry to the result log file.
   */
  private appendMergeRequestResultLog(mergeRequest: GitLabMergeRequest): void {
    const context = this.getOrCreatePullRequestMigrationContext(mergeRequest);
    const logPath = this.getMergeRequestResultLogPath();
    const payload = {
      timestamp: new Date().toISOString(),
      mergeRequestIid: mergeRequest.iid || null,
      title: mergeRequest.title,
      state: mergeRequest.state,
      mode: context.mode,
      outcome: context.outcome,
      baseSha: context.baseSha,
      headSha: context.headSha,
      baseBranch: context.baseBranch,
      headBranch: context.headBranch,
      labels: context.labels,
      warnings: context.warnings,
      temporaryBranches: context.temporaryBranches,
      deletedTemporaryBranches: context.deletedTemporaryBranches,
      failedTemporaryBranches: context.failedTemporaryBranches,
      pullRequestNumber: context.pullRequestNumber || null,
      issueNumber: context.issueNumber || null,
      startedAt: context.startedAt,
      finishedAt: new Date().toISOString(),
    };

    try {
      fs.appendFileSync(logPath, `${JSON.stringify(payload)}\n`, { encoding: 'utf8' });
      console.log(`[force-pr] Logged MR !${mergeRequest.iid} migration result to ${logPath}`);
    } catch (err) {
      console.error(
        `[force-pr] Could not write migration result log for MR !${mergeRequest.iid}.`
      );
      console.error(err);
    }
  }

  /**
   * Deletes a branch reference in GitHub if it exists.
   */
  private async deleteBranchIfExists(branch: string): Promise<boolean> {
    try {
      await utils.sleep(this.delayInMs);
      await this.githubApi.git.deleteRef({
        owner: this.githubOwner,
        repo: this.githubRepo,
        ref: `heads/${branch}`,
      });
      return true;
    } catch (err) {
      this.throwIfUnexpectedApiError(err, `delete temporary branch '${branch}'`);
      return false;
    }
  }

  /**
   * Cleans up temporary branches created for force-PR migration.
   */
  private async cleanupTemporaryBranchesForMergeRequest(
    mergeRequest: GitLabMergeRequest
  ): Promise<void> {
    const context = this.getOrCreatePullRequestMigrationContext(mergeRequest);
    if (!context.temporaryBranches.length) return;

    const uniqueTemporaryBranches = Array.from(new Set(context.temporaryBranches));
    console.log(
      `[force-pr] Cleaning up ${uniqueTemporaryBranches.length} temporary branches for MR !${mergeRequest.iid}.`
    );

    for (let branch of uniqueTemporaryBranches) {
      const deleted = await this.deleteBranchIfExists(branch);
      if (deleted) {
        context.deletedTemporaryBranches.push(branch);
        console.log(`[force-pr] Deleted temporary branch '${branch}'.`);
      } else {
        context.failedTemporaryBranches.push(branch);
        console.warn(`[force-pr] Could not delete temporary branch '${branch}' (already missing).`);
      }
    }
  }

  /**
   * Ensures a GitHub label exists for migration quality markers.
   */
  private async ensureRepositoryLabel(
    name: string,
    color: string,
    description: string
  ): Promise<void> {
    try {
      await utils.sleep(this.delayInMs);
      await this.githubApi.issues.createLabel({
        owner: this.githubOwner,
        repo: this.githubRepo,
        name,
        color,
        description,
      });
    } catch (err) {
      if (err && err.status === 422) return;
      this.throwIfUnexpectedApiError(err, `ensure label '${name}'`);
    }
  }

  /**
   * Ensures migration quality labels exist before assigning them.
   */
  private async ensureMigrationLabelsExist(mergeRequest: GitLabMergeRequest): Promise<void> {
    const context = this.getOrCreatePullRequestMigrationContext(mergeRequest);
    for (let label of context.labels) {
      if (label === degradedMigrationLabel) {
        await this.ensureRepositoryLabel(
          degradedMigrationLabel,
          'd93f0b',
          'The MR was migrated using synthetic commits due to missing commit references.'
        );
      } else if (label === inaccurateMigrationLabel) {
        await this.ensureRepositoryLabel(
          inaccurateMigrationLabel,
          'fbca04',
          'The MR was migrated with a temporary target base and may not match the original diff.'
        );
      }
    }
  }

  /**
   * Loads merge request base/head SHA references for force-migration planning.
   */
  private async resolveMergeRequestDiffRefs(
    mergeRequest: GitLabMergeRequest
  ): Promise<GitLabMergeRequestDiffRefs> {
    if (!mergeRequest.iid) {
      return { baseSha: null, headSha: null };
    }

    const refs = await this.gitlabHelper.getMergeRequestDiffRefs(mergeRequest.iid);
    const context = this.getOrCreatePullRequestMigrationContext(mergeRequest);
    context.baseSha = refs.baseSha;
    context.headSha = refs.headSha;
    context.availability = this.classifyDiffRefAvailability(refs);

    console.log(
      `[force-pr] MR !${mergeRequest.iid} diff refs => base: ${refs.baseSha || 'missing'}, head: ${
        refs.headSha || 'missing'
      }`
    );
    return refs;
  }

  /**
   * Creates and registers a temporary branch for force-PR migration.
   */
  private async createTemporaryBranchFromSha(
    mergeRequest: GitLabMergeRequest,
    branchKind: 'base' | 'head',
    sha: string
  ): Promise<string | null> {
    const branchName = this.buildTemporaryBranchName(mergeRequest, branchKind, sha);
    const created = await this.createBranchFromSha(branchName, sha);
    if (!created) {
      console.warn(
        `[force-pr] Could not create temporary ${branchKind} branch '${branchName}' from sha '${sha}'.`
      );
      return null;
    }

    this.registerTemporaryBranch(mergeRequest, branchName);
    console.log(
      `[force-pr] Created temporary ${branchKind} branch '${branchName}' from sha '${sha.substring(
        0,
        7
      )}'.`
    );
    return branchName;
  }

  /**
   * Replays synthetic commits on the specified branch as a degraded fallback strategy.
   */
  private async applySyntheticCommitFallback(
    mergeRequest: GitLabMergeRequest,
    branchName: string
  ): Promise<boolean> {
    let syntheticCommitCreated = false;
    let warningMessage: string | undefined;

    if (settings.replayMergeRequestCommitsAsSynthetic) {
      const replayResult = await this.createSyntheticCommitHistoryForPullRequest(
        mergeRequest,
        branchName
      );
      syntheticCommitCreated = replayResult.created;
      warningMessage = replayResult.warningMessage;
    }

    if (!syntheticCommitCreated) {
      syntheticCommitCreated = await this.createSyntheticCommitForPullRequest(
        mergeRequest,
        branchName,
        warningMessage
      );
    }

    if (warningMessage) {
      this.addMigrationWarning(mergeRequest, warningMessage);
    }

    if (syntheticCommitCreated) {
      const context = this.getOrCreatePullRequestMigrationContext(mergeRequest);
      context.mode = 'degraded';
      this.addMigrationLabel(mergeRequest, degradedMigrationLabel);
    }

    return syntheticCommitCreated;
  }

  /**
   * Prepares temporary base/head branches from exact diff refs for accurate migration.
   */
  private async prepareAccurateBranchesFromDiffRefs(
    mergeRequest: GitLabMergeRequest,
    refs: GitLabMergeRequestDiffRefs
  ): Promise<boolean> {
    if (!refs.baseSha || !refs.headSha) return false;

    const temporaryBaseBranch = await this.createTemporaryBranchFromSha(
      mergeRequest,
      'base',
      refs.baseSha
    );
    if (!temporaryBaseBranch) return false;

    const temporaryHeadBranch = await this.createTemporaryBranchFromSha(
      mergeRequest,
      'head',
      refs.headSha
    );
    if (!temporaryHeadBranch) return false;

    const context = this.getOrCreatePullRequestMigrationContext(mergeRequest);
    context.mode = 'accurate';
    context.baseBranch = temporaryBaseBranch;
    context.headBranch = temporaryHeadBranch;
    return true;
  }

  /**
   * Prepares degraded synthetic migration branches when exact refs are unavailable.
   */
  private async prepareDegradedSyntheticBranches(
    mergeRequest: GitLabMergeRequest
  ): Promise<boolean> {
    const context = this.getOrCreatePullRequestMigrationContext(mergeRequest);

    let baseBranch = mergeRequest.target_branch;
    let baseSha = await this.getBranchSha(baseBranch);
    if (!baseSha) {
      const seedSha = await this.getSeedBranchSha([
        mergeRequest.source_branch,
        mergeRequest.target_branch,
      ]);
      if (!seedSha) {
        this.addMigrationWarning(
          mergeRequest,
          'Could not resolve a seed SHA for degraded synthetic migration.'
        );
        return false;
      }

      const temporaryBaseBranch = await this.createTemporaryBranchFromSha(
        mergeRequest,
        'base',
        seedSha
      );
      if (!temporaryBaseBranch) return false;
      baseBranch = temporaryBaseBranch;
      baseSha = seedSha;
    }

    const sourceSha = await this.getBranchSha(mergeRequest.source_branch);
    const headSeedSha = sourceSha || baseSha;
    if (!headSeedSha) {
      this.addMigrationWarning(
        mergeRequest,
        'Could not resolve a head seed SHA for degraded synthetic migration.'
      );
      return false;
    }

    const temporaryHeadBranch = await this.createTemporaryBranchFromSha(
      mergeRequest,
      'head',
      headSeedSha
    );
    if (!temporaryHeadBranch) return false;

    const syntheticCreated = await this.applySyntheticCommitFallback(
      mergeRequest,
      temporaryHeadBranch
    );
    if (!syntheticCreated) return false;

    context.baseBranch = baseBranch;
    context.headBranch = temporaryHeadBranch;
    return true;
  }

  /**
   * Prepares an inaccurate migration when only base SHA is available.
   */
  private async prepareInaccurateBaseOnlyBranches(
    mergeRequest: GitLabMergeRequest,
    refs: GitLabMergeRequestDiffRefs
  ): Promise<boolean> {
    if (!refs.baseSha) return false;
    const context = this.getOrCreatePullRequestMigrationContext(mergeRequest);

    const temporaryBaseBranch = await this.createTemporaryBranchFromSha(
      mergeRequest,
      'base',
      refs.baseSha
    );
    if (!temporaryBaseBranch) return false;

    const sourceSha = await this.getBranchSha(mergeRequest.source_branch);
    let headBranch = mergeRequest.source_branch;
    if (!sourceSha) {
      const seedSha = await this.getSeedBranchSha([
        mergeRequest.target_branch,
        mergeRequest.source_branch,
      ]);
      if (!seedSha) {
        this.addMigrationWarning(
          mergeRequest,
          'Could not resolve source branch seed SHA for base-only inaccurate migration.'
        );
        return false;
      }

      const temporaryHeadBranch = await this.createTemporaryBranchFromSha(
        mergeRequest,
        'head',
        seedSha
      );
      if (!temporaryHeadBranch) return false;
      headBranch = temporaryHeadBranch;
      this.addMigrationWarning(
        mergeRequest,
        `Source branch '${mergeRequest.source_branch}' was missing; a temporary head branch was used.`
      );
    } else {
      const temporaryHeadBranch = await this.createTemporaryBranchFromSha(
        mergeRequest,
        'head',
        sourceSha
      );
      if (!temporaryHeadBranch) return false;
      headBranch = temporaryHeadBranch;
    }

    context.mode = 'inaccurate';
    context.baseBranch = temporaryBaseBranch;
    context.headBranch = headBranch;
    this.addMigrationLabel(mergeRequest, inaccurateMigrationLabel);
    return true;
  }

  /**
   * Plans force-PR branch strategy from base/head diff ref availability.
   */
  private async prepareForcePullRequestBranches(
    mergeRequest: GitLabMergeRequest
  ): Promise<boolean> {
    const refs = await this.resolveMergeRequestDiffRefs(mergeRequest);
    const context = this.getOrCreatePullRequestMigrationContext(mergeRequest);

    if (context.availability === 'both_present') {
      console.log(
        `[force-pr] MR !${mergeRequest.iid}: both base/head SHA available. Preparing accurate migration branches.`
      );
      const prepared = await this.prepareAccurateBranchesFromDiffRefs(mergeRequest, refs);
      if (prepared) return true;

      this.addMigrationWarning(
        mergeRequest,
        'Exact diff-ref branch reconstruction failed; falling back to degraded synthetic migration.'
      );
      return this.prepareDegradedSyntheticBranches(mergeRequest);
    }

    if (context.availability === 'base_only') {
      console.warn(
        `[force-pr] MR !${mergeRequest.iid}: head SHA missing, base SHA available. Preparing inaccurate migration.`
      );
      const prepared = await this.prepareInaccurateBaseOnlyBranches(mergeRequest, refs);
      if (prepared) return true;

      this.addMigrationWarning(
        mergeRequest,
        'Base-only migration setup failed; falling back to degraded synthetic migration.'
      );
      return this.prepareDegradedSyntheticBranches(mergeRequest);
    }

    if (context.availability === 'head_only') {
      this.addMigrationWarning(
        mergeRequest,
        'Base SHA is missing; using degraded synthetic migration.'
      );
    } else {
      this.addMigrationWarning(
        mergeRequest,
        'Both base/head SHA are missing; using degraded synthetic migration.'
      );
    }
    return this.prepareDegradedSyntheticBranches(mergeRequest);
  }

  /**
   * Adds any migration-quality labels from context to the merge request label list.
   */
  private applyMigrationContextLabels(mergeRequest: GitLabMergeRequest): void {
    const context = this.getOrCreatePullRequestMigrationContext(mergeRequest);
    if (!mergeRequest.labels) mergeRequest.labels = [];

    for (let label of context.labels) {
      if (!mergeRequest.labels.includes(label)) {
        mergeRequest.labels.push(label);
      }
    }
  }

  // ----------------------------------------------------------------------------

  /*
      This part is responsible for ensuring that pull requests can be created even if the source or target branch does not exist in GitHub,
      by creating fallback branches if necessary and allowed by settings. 
      This is needed to be able to migrate merge requests that have already been merged in GitLab, 
      as their source branch is often deleted after merging and their target branch might not exist in GitHub yet.
  */

  /**
   * Check if a pull request should be created for the given merge request, 
   * even if the source or target branch does not exist in GitHub.
   * 
   * @param mergeRequest 
   * @returns 
   */
  private shouldForcePullRequestCreation(mergeRequest: GitLabMergeRequest) {
    if (settings.forceAllMergeRequestsAsPullRequests) return true;
    return (
      settings.createDummyBranchesForMergedMRs === true &&
      mergeRequest.state === 'merged'
    );
  }

  /**
   * Try to get the sha of a branch in GitHub. 
   * It returns null if the branch does not exist or an error occurs.
   * 
   * @param branch 
   * @returns 
   */
  private async getBranchSha(branch: string): Promise<string | null> {
    try {
      await utils.sleep(this.delayInMs);
      const result = await this.githubApi.repos.getBranch({
        owner: this.githubOwner,
        repo: this.githubRepo,
        branch: branch,
      });
      return result.data.commit.sha;
    } catch (err) {
      if (err && err.status === 404) return null;
      this.throwIfUnexpectedApiError(err, `lookup branch '${branch}'`);
      return null;
    }
  }

  /**
   * Try to find a seed branch sha for creating fallback branches for pull requests.
   * 
   * @param candidateBranches 
   * @returns 
   */
  private async getSeedBranchSha(candidateBranches: string[]): Promise<string | null> {
    for (let candidateBranch of candidateBranches) {
      if (!candidateBranch) continue;
      const sha = await this.getBranchSha(candidateBranch);
      if (sha) return sha;
    }

    try {
      await utils.sleep(this.delayInMs);
      const repo = await this.githubApi.repos.get({
        owner: this.githubOwner,
        repo: this.githubRepo,
      });

      if (repo.data.default_branch) {
        const defaultBranchSha = await this.getBranchSha(repo.data.default_branch);
        if (defaultBranchSha) return defaultBranchSha;
      }
    } catch (err) {
      this.throwIfUnexpectedApiError(err, 'read repository default branch');
    }

    try {
      await utils.sleep(this.delayInMs);
      const branches = await this.githubApi.repos.listBranches({
        owner: this.githubOwner,
        repo: this.githubRepo,
        per_page: 1,
      });
      if (branches.data.length > 0) {
        return branches.data[0].commit.sha;
      }
    } catch (err) {
      this.throwIfUnexpectedApiError(err, 'list repository branches');
    }

    return null;
  }


  /**
   * Try to create a branch from the given sha. 
   * If the branch already exists, it checks if it can be retrieved and returns true if so.
   * 
   * @param branch 
   * @param sha 
   * @returns 
   */
  private async createBranchFromSha(branch: string, sha: string): Promise<boolean> {
    try {
      await utils.sleep(this.delayInMs);
      
      //make branch 
      await this.githubApi.git.createRef({
        owner: this.githubOwner,
        repo: this.githubRepo,
        ref: `refs/heads/${branch}`,
        sha: sha,
      });
      return true;
    } catch (err) {
      if (err.status === 422) {
        const existingSha = await this.getBranchSha(branch);
        return !!existingSha;
      }
      if (err.status === 404) {
        return false;
      }

      console.error(
        `Could not create fallback branch '${branch}' from sha '${sha}':`
      );
      this.throwIfUnexpectedApiError(err, `create branch '${branch}' from sha '${sha}'`);
      return false;
    }
  }

  /**
   *  Ensure that the source and target branches for a pull request exist in GitHub,
   *  creating fallback branches if necessary and allowed by settings.
   * 
   * @param mergeRequest 
   * @param branch 
   * @param branchType 
   * @param forceCreate 
   * @param candidateBranches 
   * @returns 
   */
  private async ensureBranchExistsForPullRequest(
    mergeRequest: GitLabMergeRequest,
    branch: string,
    branchType: 'source' | 'target',
    forceCreate: boolean,
    candidateBranches: string[]
  ): Promise<boolean> {
    const existingSha = await this.getBranchSha(branch);
    if (existingSha) return true;

    const gitlabBranches = await this.gitlabHelper.getAllBranches();
    const existsInGitlab = gitlabBranches.find(b => b.name === branch);

    if (!forceCreate) {
      if (existsInGitlab) {
        console.error(
          `The '${branch}' branch exists on GitLab but has not been migrated to GitHub. Please migrate the branch before migrating pull request #${mergeRequest.iid}.`
        );
        return false;
      }

      if (branchType === 'target') {
        console.error(
          `Merge request ${mergeRequest.iid}: target branch '${branch}' does not exist => cannot migrate pull request, creating an issue instead.`
        );
      } else {
        console.error(
          `Pull request #${mergeRequest.iid}: source branch '${branch}' does not exist => cannot migrate pull request, creating an issue instead.`
        );
      }
      return false;
    }

    if (existsInGitlab) {
      console.warn(
        `Branch '${branch}' exists in GitLab but not in GitHub. Creating fallback branch for MR !${mergeRequest.iid}.`
      );
    } else {
      console.warn(
        `Branch '${branch}' does not exist in GitLab or GitHub. Creating fallback branch for MR !${mergeRequest.iid}.`
      );
    }

    const seedSha = await this.getSeedBranchSha(candidateBranches);
    if (!seedSha) {
      console.error(
        `Could not create fallback branch '${branch}' for merge request !${mergeRequest.iid}: no seed branch found in GitHub repository.`
      );
      return false;
    }

    const created = await this.createBranchFromSha(branch, seedSha);
    if (created) {
      console.log(
        `Created fallback branch '${branch}' from '${seedSha.substring(0, 7)}' for merge request !${mergeRequest.iid}.`
      );
    }
    return created;
  }


  /**
   *  Try to create a pull request on GitHub for the given GitLab merge request.
   *  If the source or target branch does not exist in GitHub, it tries to create fallback branches if allowed by settings.
   *  If pull request creation fails due to missing branches and fallback creation is not allowed or fails, 
   *  it creates an issue instead (if allowed by settings).
   * 
   * @param commit 
   * @returns 
   */
  private getCommitTimestamp(commit: GitLabCommit): number {
    const authoredAt = commit.authored_date
      ? new Date(commit.authored_date).getTime()
      : 0;
    const committedAt = commit.committed_date
      ? new Date(commit.committed_date).getTime()
      : 0;
    const createdAt = commit.created_at ? new Date(commit.created_at).getTime() : 0;

    return authoredAt || committedAt || createdAt || 0;
  }

  /**
   * Create a synthetic commit on GitHub for a given GitLab merge request commit, to preserve metadata 
   * in the pull request history when the original source branch is not available and settings.
   * 
   * @param mergeRequest 
   * @param commit 
   * @param index 
   * @param totalCount 
   * @returns 
   */
  private async createSyntheticCommitFromMergeRequestCommit(
    mergeRequest: GitLabMergeRequest,
    commit: GitLabCommit,
    index: number,
    totalCount: number,
    branchName: string
  ): Promise<boolean> {
    const shortSha = (commit.short_id || commit.id || 'unknown').replace(
      /[^a-zA-Z0-9_-]/g,
      ''
    );
    const sequence = (`0000${index + 1}`).slice(-4);
    const syntheticFilePath = `.gitlab2github/mr-${mergeRequest.iid || 'unknown'}/${sequence}-${shortSha}.md`;

    const commitTitle = (commit.title || commit.message || '').trim();
    const commitMessage = commitTitle
      ? commitTitle
      : `[synthetic] Replay GitLab MR !${mergeRequest.iid} commit ${index + 1}/${totalCount}`;

    const syntheticBody = [
      '# Synthetic commit replay',
      '',
      'This commit mirrors metadata from a GitLab merge request commit.',
      '',
      `GitLab MR: !${mergeRequest.iid}`,
      `Sequence: ${index + 1}/${totalCount}`,
      `Original commit SHA: ${commit.id || 'unknown'}`,
      `Original short SHA: ${commit.short_id || 'unknown'}`,
      `Author: ${commit.author_name || 'unknown'} <${commit.author_email || 'unknown'}>`,
      `Created at: ${commit.created_at || 'unknown'}`,
      '',
      'Original message:',
      '',
      commit.message || commit.title || '(empty)',
    ].join('\n');

    try {
      await utils.sleep(this.delayInMs);
      await this.githubApi.repos.createOrUpdateFileContents({
        owner: this.githubOwner,
        repo: this.githubRepo,
        path: syntheticFilePath,
        message: commitMessage,
        content: Buffer.from(syntheticBody, 'utf8').toString('base64'),
        branch: branchName,
      });
      return true;
    } catch (err) {
      console.error(
        `Could not replay synthetic commit ${index + 1}/${totalCount} for merge request !${mergeRequest.iid}.`
      );
      this.throwIfUnexpectedApiError(
        err,
        `create synthetic replay commit ${index + 1}/${totalCount} for MR !${mergeRequest.iid}`
      );
      return false;
    }
  }

  /**
   *  Create synthetic commits on GitHub for all commits in a given GitLab merge request,
   *  to preserve metadata in the pull request history when the original source branch is not available and settings.
   *  createDummyBranchesForMergedMRs is true.
   * 
   * @param mergeRequest 
   * @returns 
   */
  private async createSyntheticCommitHistoryForPullRequest(
    mergeRequest: GitLabMergeRequest,
    branchName: string
  ): Promise<{ created: boolean; warningMessage?: string }> {
    if (!mergeRequest.iid) {
      return {
        created: false,
        warningMessage:
          'Could not replay GitLab MR commits because the merge request IID is missing.',
      };
    }

    let commits = await this.gitlabHelper.getAllMergeRequestCommits(
      mergeRequest.iid
    );
    if (!commits.length) {
      const warningMessage =
        `Could not load commit history for GitLab MR !${mergeRequest.iid}. ` +
        `Proceeding with a single synthetic fallback commit.`;
      console.error(
        `No GitLab MR commits found for merge request !${mergeRequest.iid}.`
      );
      return { created: false, warningMessage };
    }

    commits = commits.sort(
      (a, b) => this.getCommitTimestamp(a) - this.getCommitTimestamp(b)
    );

    console.log(
      `Replaying ${commits.length} commit metadata entries from GitLab MR !${mergeRequest.iid} into '${branchName}'.`
    );

    let createdCount = 0;
    for (let i = 0; i < commits.length; i++) {
      const created = await this.createSyntheticCommitFromMergeRequestCommit(
        mergeRequest,
        commits[i],
        i,
        commits.length,
        branchName
      );

      if (!created) {
        if (createdCount > 0) {
          console.warn(
            `Partial replay for merge request !${mergeRequest.iid} (${createdCount}/${commits.length} commits).`
          );
          return { created: true };
        }
        return {
          created: false,
          warningMessage:
            `Could not replay commits for GitLab MR !${mergeRequest.iid}. ` +
            `Proceeding with a single synthetic fallback commit.`,
        };
      }
      createdCount++;
    }

    return { created: createdCount > 0 };
  }

  /**
   *  Create a single synthetic commit on GitHub for a given GitLab merge request,
   *  to serve as a seed for pull request creation when the original source branch is not available 
   *  and commit history replay is not enabled or fails.
   * 
   * @param mergeRequest 
   * @returns 
   */
  private async createSyntheticCommitForPullRequest(
    mergeRequest: GitLabMergeRequest,
    branchName: string,
    warningMessage?: string
  ): Promise<boolean> {
    const syntheticFilePath =
      `.gitlab2github/synthetic-mr-${mergeRequest.iid || 'unknown'}-` +
      `${Date.now()}.md`;

    const syntheticBody = [
      '# Synthetic migration commit',
      '',
      'This commit was created automatically to preserve MR->PR migration.',
      '',
      `GitLab MR: !${mergeRequest.iid}`,
      `Source: ${branchName}`,
      `Target: ${mergeRequest.target_branch}`,
      `Created at: ${new Date().toISOString()}`,
      warningMessage ? `Warning: ${warningMessage}` : '',
    ].join('\n');

    try {
      await utils.sleep(this.delayInMs);
      await this.githubApi.repos.createOrUpdateFileContents({
        owner: this.githubOwner,
        repo: this.githubRepo,
        path: syntheticFilePath,
        message: `[synthetic] Seed PR for GitLab MR !${mergeRequest.iid}`,
        content: Buffer.from(syntheticBody, 'utf8').toString('base64'),
        branch: branchName,
      });

      console.log(
        `Created synthetic commit on '${branchName}' for merge request !${mergeRequest.iid}.`
      );
      return true;
    } catch (err) {
      console.error(
        `Could not create synthetic commit for merge request !${mergeRequest.iid}.`
      );
      this.throwIfUnexpectedApiError(
        err,
        `create synthetic seed commit for MR !${mergeRequest.iid}`
      );
      return false;
    }
  }

  // ----------------------------------------------------------------------------

  /**
   * Create a pull request. A pull request can only be created if both the target and source branches exist on the GitHub
   * repository. In many cases, the source branch is deleted when the merge occurs, and the merge request may not be able
   * to be migrated. In this case, an issue is created instead with a 'gitlab merge request' label.
   * @param mergeRequest the GitLab merge request object that we want to duplicate
   * @returns {Promise<Promise<{data: null}>|Promise<Github.Response<Github.PullsCreateResponse>>|Promise<{data: *}>>}
   */
  async createPullRequest(mergeRequest: GitLabMergeRequest) {
    const context = this.getOrCreatePullRequestMigrationContext(mergeRequest);
    const forceCreate = this.shouldForcePullRequestCreation(mergeRequest);
    let canCreate = forceCreate || !this.useIssuesForAllMergeRequests;
    context.baseBranch = mergeRequest.target_branch;
    context.headBranch = mergeRequest.source_branch;

    if (canCreate && forceCreate) {
      canCreate = await this.prepareForcePullRequestBranches(mergeRequest);
    } else if (canCreate) {
      canCreate = await this.ensureBranchExistsForPullRequest(
        mergeRequest,
        mergeRequest.target_branch,
        'target',
        forceCreate,
        [mergeRequest.source_branch]
      );

      if (canCreate) {
        canCreate = await this.ensureBranchExistsForPullRequest(
          mergeRequest,
          mergeRequest.source_branch,
          'source',
          forceCreate,
          [mergeRequest.target_branch]
        );
      }
    }

    if (settings.dryRun) {
      this.markPullRequestMigrationOutcome(mergeRequest, 'skipped');
      return Promise.resolve({ data: mergeRequest });
    }

    if (canCreate) {
      let bodyConverted = await this.convertIssuesAndComments(
        mergeRequest.description,
        mergeRequest,
        true,
        true,
        true,
      );
      if (context.warnings.length > 0) {
        const warningBlock =
          '\n\n---\n**Migration warnings**\n' +
          context.warnings.map(w => `- ${w}`).join('\n');
        bodyConverted += warningBlock;
      }

      // GitHub API Documentation to create a pull request: https://developer.github.com/v3/pulls/#create-a-pull-request
      let props = {
        owner: this.githubOwner,
        repo: this.githubRepo,
        title: mergeRequest.title.trim(),
        body: bodyConverted,
        head: context.headBranch,
        base: context.baseBranch,
      };

      await utils.sleep(this.delayInMs);

      try {
        // try to create the GitHub pull request from the GitLab issue
        const response = await this.githubApi.pulls.create(props);
        context.pullRequestNumber = response.data.number;
        this.markPullRequestMigrationOutcome(mergeRequest, 'pull_request');
        return Promise.resolve(response);
      } catch (err) {
        if (err.status === 422 && forceCreate) {
          console.error(
            `Pull request #${mergeRequest.iid} - initial create failed with 422 in force mode, trying synthetic fallback.`
          );
          const syntheticCommitCreated = await this.applySyntheticCommitFallback(
            mergeRequest,
            context.headBranch
          );

          if (syntheticCommitCreated) {
            this.applyMigrationContextLabels(mergeRequest);
            await utils.sleep(this.delayInMs);
            try {
              const retryResponse = await this.githubApi.pulls.create(props);
              context.pullRequestNumber = retryResponse.data.number;
              this.markPullRequestMigrationOutcome(mergeRequest, 'pull_request');
              return Promise.resolve(retryResponse);
            } catch (retryErr) {
              if (retryErr.status !== 422) {
                this.throwIfUnexpectedApiError(
                  retryErr,
                  `retry pull request creation for MR !${mergeRequest.iid}`
                );
              }
            }
          }

          console.error(
            `Pull request #${mergeRequest.iid} - could not create PR even after synthetic fallback => creating an issue instead.`
          );
        } else if (err.status === 422) {
          console.error(
            `Pull request #${mergeRequest.iid} - attempt to create has failed, assume '${mergeRequest.source_branch}' has already been merged => cannot migrate pull request, creating an issue instead.`
          );
          // fall through to next section
        } else {
          this.throwIfUnexpectedApiError(
            err,
            `create pull request for MR !${mergeRequest.iid}`
          );
        }
      }
    }

    // Failing all else, create an issue with a descriptive title

    let mergeStr =
      '_Merges ' +
      mergeRequest.source_branch +
      ' -> ' +
      mergeRequest.target_branch +
      '_\n\n';
    let bodyConverted = await this.convertIssuesAndComments(
      mergeStr + mergeRequest.description,
      mergeRequest,
      !this.userIsCreator(mergeRequest.author) || !settings.useIssueImportAPI,
      true,
      true,
    );
    this.applyMigrationContextLabels(mergeRequest);

    if (settings.useIssueImportAPI) {
      let assignees = this.convertAssignees(mergeRequest);

      let props: IssueImport = {
        title: mergeRequest.title.trim() + ' - [' + mergeRequest.state + ']',
        body: bodyConverted,
        assignee: assignees.length > 0 ? assignees[0] : undefined,
        created_at: mergeRequest.created_at,
        updated_at: mergeRequest.updated_at,
        closed:
          mergeRequest.state === 'merged' || mergeRequest.state === 'closed',
        labels: ['gitlab merge request'],
      };

      console.log('\tMigrating pull request comments...');
      let comments: CommentImport[] = [];

      if (!mergeRequest.iid) {
        console.log(
          '\t...this is a placeholder for a deleted GitLab merge request, no comments are created.'
        );
      } else {
        let discussions = await this.gitlabHelper.getAllMergeRequestDiscussions(
          mergeRequest.iid
        );
        comments = await this.processDiscussionsIntoComments(discussions);
      }

      const issueNumber = await this.requestImportIssue(props, comments);
      context.issueNumber = issueNumber;
      this.markPullRequestMigrationOutcome(mergeRequest, 'issue');
      return issueNumber;
    } else {
      let props = {
        owner: this.githubOwner,
        repo: this.githubRepo,
        assignees: this.convertAssignees(mergeRequest),
        title: mergeRequest.title.trim() + ' - [' + mergeRequest.state + ']',
        body: bodyConverted,
      };

      // Add a label to indicate the issue is a merge request
      if (!mergeRequest.labels) mergeRequest.labels = [];
      mergeRequest.labels.push('gitlab merge request');

      const issueResponse = await this.githubApi.issues.create(props);
      context.issueNumber = issueResponse.data.number;
      this.markPullRequestMigrationOutcome(mergeRequest, 'issue');
      return issueResponse;
    }
  }

  // ----------------------------------------------------------------------------

  /**
   * Creates the information required for a new review comment.
   * See: https://docs.github.com/en/rest/pulls/comments?apiVersion=2022-11-28#create-a-review-comment-for-a-pull-request
   */
  static createReviewCommentInformation(position, repoLink: string): object | null {
    if (
      !repoLink ||
      !repoLink.startsWith(gitHubLocation) ||
      !position ||
      !position.head_sha
    ) {
      return null;
    }

    let head_sha = position.head_sha;
    let side = '';
    let path = '';
    let line = null;

    if (
      (position.new_line && position.new_path) ||
      (position.old_line && position.old_path)
    ) {
      if (!position.old_line || !position.old_path) {
        side = 'RIGHT';
        path = position.new_path;
        line = position.new_line;
      } else {
        side = 'LEFT';
        path = position.old_path;
        line = position.old_line;
        // use the start_sha since the head_sha does not contain the line anymore
        // head_sha = position.start_sha;
      }
    }

    if (!path || !line) {
      return null;
    }

    // figure out new commit
    const cherry_picked_commit = settings.commitMap && settings.commitMap[head_sha];
    if (cherry_picked_commit) {
      head_sha = cherry_picked_commit;
    }

    let data = {
      commit_id: head_sha,
      path: path,
      side: side,
      line: line,
    };

    if (position.line_range && position.line_range.start && position.line_range.end) {
      const start = position.line_range.start;
      const end = position.line_range.end;
      const start_line = start.type === 'new' ? start.new_line : start.old_line;
      const end_line = end.type === 'new' ? end.new_line : end.old_line;
      data.line = end_line;

      // deal with multi-line comments
      if (start_line != end_line) {
        data['start_line'] = start_line;
        data['start_side'] = side;
      }
    }

    return data;
  }

  /**
   * Create comments for the pull request
   * @param pullRequest the GitHub pull request object
   * @param mergeRequest the GitLab merge request object
   */
  async createPullRequestComments(
    pullRequest: Pick<GitHubPullRequest, 'number'>,
    mergeRequest: GitLabMergeRequest
  ): Promise<void> {
    console.log('\tMigrating pull request comments...');
    const repoLink = `${this.githubUrl}/${this.githubOwner}/${this.githubRepo}`;

    if (!mergeRequest.iid) {
      console.log(
        '\t...this is a placeholder for a deleted GitLab merge request, no comments are created.'
      );
      return Promise.resolve();
    }

    let discussions = await this.gitlabHelper.getAllMergeRequestDiscussions(
      mergeRequest.iid
    );
    
    // if there are no notes, then there is nothing to do!
    if (discussions.length === 0) {
      console.log(
        `\t...no pull request comments available, nothing to migrate.`
      );
      return;
    }
    // Sort notes in ascending order of when they were created (by id)
    discussions = discussions.sort((a, b) => a.notes[0].id - b.notes[0].id);

    let nrOfMigratedNotes = 0;
    let nrOfSkippedNotes = 0;
    for (let discussion of discussions) {
      if (discussion.individual_note) {
        const gotMigrated = await this.processNote(discussion.notes[0], pullRequest);
        if (gotMigrated) {
          nrOfMigratedNotes++;
        }
        else {
          nrOfSkippedNotes++;
        }
      }
      else {
        // console.log('Processing discussion:');
        let discussionBody = '**Discussion in GitLab:**\n\n';
        let reviewComments = [];

        for (let note of discussion.notes) {
          if (this.checkIfNoteCanBeSkipped(note.body)) {
            nrOfSkippedNotes++;
            continue;
          }

          if (note.type === 'DiffNote') {
            const reviewCommentInfo = GithubHelper.createReviewCommentInformation(
              note.position,
              repoLink
            );
            if (reviewCommentInfo) {
              reviewComments.push({
                body: await this.convertIssuesAndComments(note.body, note, true, false),
                ...reviewCommentInfo,
              });
            }
          } 
          
          // create regular comment either way, in case the review comment cannot be created
          const add_line_ref = discussion.notes.indexOf(note) === 0;
          let bodyConverted = await this.convertIssuesAndComments(note.body, note, true, add_line_ref);
          discussionBody += bodyConverted;
          discussionBody += '\n\n';
          nrOfMigratedNotes++;
        }

        await utils.sleep(this.delayInMs);

        if (!settings.dryRun) {
          let create_regular_comment = true;
          if (reviewComments.length > 0) {
            create_regular_comment = false;
            const first_comment = reviewComments[0];
            
            let new_review_comment = await this.githubApi.pulls.createReviewComment({
              owner: this.githubOwner,
              repo: this.githubRepo,
              pull_number: pullRequest.number,
              ...first_comment,
            }).catch(x => {
              let use_fallback = false;
              if (x.status === 422) {
                if (x.response.data.message === 'Validation Failed') {
                  let validation_error = x.response.data.errors[0];
                  if (validation_error.message.endsWith(' is not part of the pull request')) {
                    // fall back to creating a regular comment for the discussion
                    create_regular_comment = true;
                    use_fallback = true;
                    console.log('fallback to regular comment');
                  }
                }
              }

              if (!use_fallback) {
                console.error('could not create GitHub pull request review comment!');
                console.error(x);
                process.exit(1);
              }
            });

            if (!create_regular_comment) {
              for (let reviewComment of reviewComments.slice(1)) {
                // await utils.sleep(this.delayInMs);
                this.githubApi.pulls.createReplyForReviewComment({
                  owner: this.githubOwner,
                  repo: this.githubRepo,
                  pull_number: pullRequest.number,
                  comment_id: (new_review_comment as {data: {id: number}}).data.id,
                  body: reviewComment.body,
                }).catch(x => {
                  console.error('could not create GitHub reply for pull request review comment!');
                  console.error(x);
                  process.exit(1);
                });
              }
            }
          }

          if (create_regular_comment) {
            await this.githubApi.issues
              .createComment({
                owner: this.githubOwner,
                repo: this.githubRepo,
                issue_number: pullRequest.number,
                body: discussionBody,
              })
              .catch(x => {
                console.error('could not create GitHub issue comment!');
                console.error(x);
                process.exit(1);
              });
            }
        }
      }
    }

    console.log(
      `\t...Done creating pull request comments (migrated ${nrOfMigratedNotes} pull request comments, skipped ${
        nrOfSkippedNotes
      } pull request comments)`
    );
  }

  // ----------------------------------------------------------------------------

  /**
   * Update the pull request data. The GitHub Pull Request API does not supply mechanisms to set the milestone, assignee,
   * or labels; these data are set via the Issues API in this function
   * @param pullRequest the GitHub pull request object
   * @param mergeRequest the GitLab pull request object
   * @returns {Promise<Github.Response<Github.IssuesUpdateResponse>>}
   */
  async updatePullRequestData(
    pullRequest: Pick<GitHubPullRequest, 'number'>,
    mergeRequest: GitLabMergeRequest
  ) {
    let props: RestEndpointMethodTypes['issues']['update']['parameters'] = {
      owner: this.githubOwner,
      repo: this.githubRepo,
      issue_number: pullRequest.number,
    };

    props.assignees = this.convertAssignees(mergeRequest);
    props.milestone = this.convertMilestone(mergeRequest);
    props.labels = this.convertLabels(mergeRequest);

    return await this.githubApi.issues.update(props);
  }

  // ----------------------------------------------------------------------------

  /**
   * Update the pull request state
   * @param pullRequest GitHub pull request object
   * @param mergeRequest GitLab pull request object
   * @returns {Promise<Promise<Github.AnyResponse>|Github.Response<Github.PullsUpdateResponse>|Promise<void>>}
   */
  async updatePullRequestState(
    pullRequest: Pick<GitHubPullRequest, 'number' | 'state'>,
    mergeRequest: GitLabMergeRequest
  ) {
    if (
      mergeRequest.state === 'merged' &&
      pullRequest.state !== 'closed' &&
      !settings.dryRun
    ) {
      // Merging the pull request adds new commits to the tree; to avoid that, just close the merge requests
      mergeRequest.state = 'closed';
    }

    // Default state is open so we don't have to update if the request is closed
    if (mergeRequest.state !== 'closed' || pullRequest.state === 'closed')
      return;

    let props: RestEndpointMethodTypes['issues']['update']['parameters'] = {
      owner: this.githubOwner,
      repo: this.githubRepo,
      issue_number: pullRequest.number,
      state: mergeRequest.state,
    };

    await utils.sleep(this.delayInMs);

    if (settings.dryRun) {
      return Promise.resolve();
    }

    // Use the Issues API; all pull requests are issues, and we're not modifying any pull request-specific fields. This
    // then works for merge requests that cannot be created and are migrated as issues.
    return await this.githubApi.issues.update(props);
  }

  // ----------------------------------------------------------------------------

  /**
   * Creates issues extracting commments from gitlab notes
   * @param milestones GitHub milestones
   * @param issue GitLab issue
   */
  async createIssueAndComments(issue: GitLabIssue) {
    if (settings.useIssueImportAPI) {
      await this.importIssueAndComments(issue);
    } else {
      const githubIssueData = await this.createIssue(issue);
      const githubIssue = githubIssueData.data;
      // add any comments/notes associated with this issue
      await this.createIssueComments(
        githubIssue as GitHubIssue,
        issue as GitLabIssue
      );
      // make sure to close the GitHub issue if it is closed in GitLab
      await this.updateIssueState(
        githubIssue as GitHubIssue,
        issue as GitLabIssue
      );
    }
  }

  // ----------------------------------------------------------------------------

  // TODO fix unexpected type coercion risk
  /**
   * Converts issue body or issue comments from GitLab to GitHub. That means:
   * - (optionally) Adds a line at the beginning indicating which original user created the
   *   issue or the comment and when - because the GitHub API creates everything
   *   as the API user
   * - Changes username from GitLab to GitHub in "mentions" (@username)
   * - Changes milestone references to links
   * - Changes MR references to PR references, taking into account the changes
   *   in indexing due to GitHub PRs using following the same numbering as
   *   issues
   * - Changes issue numbers (necessary e.g. if dummy GH issues were not
   *   created for deleted GL issues).
   *
   * FIXME: conversion should be deactivated depending on the context in the
   *  markdown, e.g. strike-through text for labels, or code blocks for all
   *  references.
   *
   * @param str Body of the GitLab note
   * @param item GitLab item to which the note belongs
   * @param add_line Set to true to add the line with author and creation date
   * @param add_line_ref Set to true to add the line ref to the comment
   * @param add_issue_information Set to true to add assignees, reviewers, and approvers
   */
  async convertIssuesAndComments(
    str: string,
    item: GitLabIssue | GitLabMergeRequest | GitLabNote | MilestoneImport | GitLabDiscussionNote,
    add_line: boolean = true,
    add_line_ref: boolean = true,
    add_issue_information: boolean = false,
  ): Promise<string> {
    // A note on implementation:
    // We don't convert project names once at the beginning because otherwise
    // we would have to check whether "text#23" refers to issue 23 or not, and
    // so on for MRs, milestones, etc.
    // Instead we consider either project#issue or " #issue" with non-word char
    // before the #, and we do the same for MRs, labels and milestones.

    const repoLink = `${this.githubUrl}/${this.githubOwner}/${this.githubRepo}`;
    const hasUsermap =
      settings.usermap !== null && Object.keys(settings.usermap).length > 0;
    const hasProjectmap =
      settings.projectmap !== null &&
      Object.keys(settings.projectmap).length > 0;

    if (add_line) str = GithubHelper.addMigrationLine(str, item, repoLink, add_line_ref);
    let reString = '';

    // Store usernames found in the text
    const matches: Array<string> = str.match(usernameRegex);
    if (matches && matches.length > 0) {
      for (const username of matches) {
        this.users.add(username.substring(1));
      }
    }

    //
    // User name conversion
    //

    if (hasUsermap) {
      reString = '@' + Object.keys(settings.usermap).join('|@');
      str = str.replace(
        new RegExp(reString, 'g'),
        match => '@' + settings.usermap[match.substring(1)]
      );
    }

    //
    // Issue reference conversion
    //

    let issueReplacer = (match: string) => {
      // TODO: issueMap
      return '#' + match;
    };

    if (hasProjectmap) {
      reString =
        '(' + Object.keys(settings.projectmap).join(')#(\\d+)|(') + ')#(\\d+)';
      str = str.replace(
        new RegExp(reString, 'g'),
        (_, p1, p2) => settings.projectmap[p1] + '#' + issueReplacer(p2)
      );
    }
    reString = '(?<=\\W)#(\\d+)';
    str = str.replace(new RegExp(reString, 'g'), (_, p1) => issueReplacer(p1));

    //
    // Milestone reference replacement
    //

    let milestoneReplacer = (
      number: string = '',
      title: string = '',
      repo: string = ''
    ) => {
      let milestone: SimpleMilestone;
      if (this.milestoneMap) {
        if (number) {
          milestone = this.milestoneMap.get(parseInt(number));
        } else if (title) {
          for (let m of this.milestoneMap.values()) {
            if (m.title === title) {
              milestone = m;
              break;
            }
          }
        }
      }
      if (milestone) {
        const repoLink = `${this.githubUrl}/${this.githubOwner}/${
          repo || this.githubRepo
        }`;
        return `[${milestone.title}](${repoLink}/milestone/${milestone.number})`;
      }
      console.log(
        `\tMilestone '${number || title}' not found in milestone map.`
      );
      return `'Reference to deleted milestone ${number || title}'`;
    };

    if (hasProjectmap) {
      // Replace: project%"Milestone"
      reString =
        '(' +
        Object.keys(settings.projectmap).join(')%(".*?")|(') +
        ')%(".*?")';
      str = str.replace(
        new RegExp(reString, 'g'),
        (_, p1, p2) => `Milestone ${p2} in ${settings.projectmap[p1]}`
      );

      // Replace: project%nn
      reString =
        '(' + Object.keys(settings.projectmap).join(')%(\\d+)|(') + ')%(\\d+)';
      str = str.replace(
        new RegExp(reString, 'g'),
        (_, p1, p2) =>
          `[Milestone ${p2} in ${settings.projectmap[p1]}](${this.githubUrl}/${this.githubOwner}/${settings.projectmap[p1]})`
      );
    }
    // Replace: %"Milestone"
    reString = '(?<=\\W)%"(.*?)"';
    str = str.replace(new RegExp(reString, 'g'), (_, p1) =>
      milestoneReplacer('', p1)
    );

    // Replace: %nn
    reString = '(?<=\\W)%(\\d+)';
    str = str.replace(new RegExp(reString, 'g'), (_, p1) =>
      milestoneReplacer(p1, '')
    );

    // Replace github.com URLs to other organizations with redirect.github.com to avoid backlink spam
    let urlMassager = (str: string) => {
      return 'redirect.github.com';
    }

    // Keep owner internal links/back links intact
    reString = `((?:to|redirect\\.|www\\.)?github\\.com)(?!\\/${settings.github.owner}\\/)`;
    str = str.replace(new RegExp(reString, 'g'), (_, p1) => urlMassager(p1));

    //
    // Label reference conversion
    //

    // FIXME: strike through in markdown is done as in: ~this text~
    // These regexes will capture ~this as a label. If it is among the migrated
    // labels, then it will be linked.

    let labelReplacer = (label: string) => {};

    // // Single word named label
    // if (hasProjectmap) {
    //   const reChunk = '~([^~\\s\\.,;:\'"!@()\\\\\\[\\]])+(?=[^~\\w])';
    //   reString =
    //     '('
    //     + Object.keys(settings.projectmap).join(')' + reChunk + '|(')
    //     + ')'
    //     + reChunk;
    //   str = str.replace(new RegExp(reString, 'g'),
    //   (_, p1, p2) => )

    //   TODO
    // } else {
    //   ...
    // }

    // // Quoted named label
    // reString = '~"([^~"]|\\w)+"(?=[^~\\w])';

    //
    // MR reference conversion
    //
    // TODO

    str = await utils.migrateAttachments(
      str,
      this.repoId,
      settings.s3,
      this.gitlabHelper
    );

    if (add_issue_information && settings.conversion.addIssueInformation) {
      let issue = item as GitLabIssue;
      str = await this.addIssueInformation(issue, str)
    }

    if ('web_url' in item) {
      str += '\n\n*Migrated from GitLab: ' + item.web_url + '*';
    }

    return str;
  }

  // ----------------------------------------------------------------------------

  /**
   * Adds a line of text at the beginning of a comment that indicates who, when
   * and from GitLab.
   */
  static addMigrationLine(str: string, item: any, repoLink: string, add_line_ref: boolean = true): string {
    if (!item || !item.author || !item.author.username || !item.created_at) {
      return str;
    }

    const dateformatOptions: Intl.DateTimeFormatOptions = {
      month: 'short',
      day: 'numeric',
      year: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      hour12: false,
      timeZoneName: 'short',
    };

    const formattedDate = new Date(item.created_at).toLocaleString(
      'en-US',
      dateformatOptions
    );

    const attribution = `***In GitLab by @${item.author.username} on ${formattedDate}:***`;
    const lineRef =
      item && item.position && add_line_ref
        ? GithubHelper.createLineRef(item.position, repoLink)
        : '';

    const summary = attribution + (lineRef ? `\n\n${lineRef}` : '');

    return `${summary}\n\n${str}`;
  }

  /**
   * When migrating in-line comments to GitHub then creates a link to the
   * appropriate line of the diff.
   */
  static createLineRef(position, repoLink: string): string {
    if (
      !repoLink ||
      !repoLink.startsWith(gitHubLocation) ||
      !position ||
      !position.head_sha
    ) {
      return '';
    }

    const base_sha = position.base_sha;
    const head_sha = position.head_sha;

    var path = '';
    var line = '';
    var slug = '';
    var ref = '';

    const crypto = require('crypto');

    if (
      (position.new_line && position.new_path) ||
      (position.old_line && position.old_path)
    ) {
      var side = '';
      if (!position.old_line || !position.old_path) {
        side = 'R';
        path = position.new_path;
        line = position.new_line;
      } else {
        side = 'L';
        path = position.old_path;
        line = position.old_line;
      }
      const hash = crypto.createHash('sha256').update(path).digest('hex');
      slug = `#diff-${hash}${side}${line}`;
      ref = `${path} line ${line}`;
    } else if (position.old_path) {
      path = position.old_path;
      const hash = crypto.createHash('sha256').update(path).digest('hex');
      slug = `#diff-${hash}`;
      ref = path;
    } else {
      ref = head_sha;
    }

    let lineRef = `Commented on [${ref}](${repoLink}/compare/${base_sha}..${head_sha}${slug})\n\n`;

    if (position.line_range) {
      if (position.line_range.start.type === 'new') {
        const startLine = position.line_range.start.new_line;
        const endLine = position.line_range.end.new_line;
        const lineRange = (startLine !== endLine) ? `L${startLine}-L${endLine}` : `L${startLine}`;
        lineRef += `${repoLink}/blob/${head_sha}/${path}#${lineRange}\n\n`;
      }
      else {
        const startLine = position.line_range.start.old_line;
        const endLine = position.line_range.end.old_line;
        const lineRange = (startLine !== endLine) ? `L${startLine}-L${endLine}` : `L${startLine}`;
        lineRef += `${repoLink}/blob/${head_sha}/${path}#${lineRange}\n\n`;
      }
    }

    return lineRef;
  }

  async addIssueInformation(issue: GitLabIssue | GitLabMergeRequest, description: string): Promise<string> {
    let bodyConverted = description;

    let assignees = issue.assignees.map(a => a.username) as string[];
    bodyConverted += utils.organizationUsersString(assignees, "Assignees");

    // check whether issue is of type GitLabMergeRequest
    if (issue.reviewers) {
      let mergeRequest = issue as GitLabMergeRequest;

      let mrReviewers = mergeRequest.reviewers.map(a => a.username) as string[];
      bodyConverted += utils.organizationUsersString(mrReviewers, 'Reviewers');

      let approvals = await this.gitlabHelper.getMergeRequestApprovals(mergeRequest.iid);
      bodyConverted += utils.organizationUsersString(approvals, 'Approved by');
    }

    return bodyConverted;
  }

  /**
   * Meh...
   * @param milestoneMap
   */
  async registerMilestoneMap(milestoneMap?: Map<number, SimpleMilestone>) {
    if (milestoneMap) {
      this.milestoneMap = milestoneMap;
    } else if (!milestoneMap && !this.milestoneMap) {
      let milestoneData = await this.getAllGithubMilestones();
      this.milestoneMap = new Map<number, SimpleMilestone>();
      milestoneData.forEach(m => this.milestoneMap.set(m.number, m));
    }
  }

  /**
   * Deletes the GH repository, then creates it again.
   */
  async recreateRepo() {
    let params = {
      owner: this.githubOwner,
      repo: this.githubRepo,
    };

    try {
      console.log(`Deleting repo ${params.owner}/${params.repo}...`);
      await this.githubApi.repos.delete(params);
      console.log('\t...done.');
    } catch (err) {
      if (err.status == 404) console.log(' not found.');
      else console.error(`\n\tSomething went wrong: ${err}.`);
    }
    try {
      if (this.githubOwnerIsOrg) {
        console.log(`Creating repo in organisation ${this.githubOwner}/${this.githubRepo}...`);
        await this.githubApi.repos.createInOrg({
          org: this.githubOwner,
          name: this.githubRepo,
          private: true,
        });
      } else {
        console.log(`Creating repo ${this.githubTokenOwner}/${this.githubRepo}...`);
        await this.githubApi.repos.createForAuthenticatedUser({
          name: this.githubRepo,
          private: true,
        });
      }
      console.log('\t...done.');
    } catch (err) {
      console.error(`\n\tSomething went wrong: ${err}.`);
    }
    await utils.sleep(this.delayInMs);
  }
}
