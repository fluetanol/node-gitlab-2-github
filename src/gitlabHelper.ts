import { Gitlab } from '@gitbeaker/node';
import {
  CommitSchema,
  DiscussionNote,
  DiscussionSchema,
  IssueSchema,
  MergeRequestSchema,
  MilestoneSchema,
  NoteSchema,
  UserSchema,
} from '@gitbeaker/core/dist/types/types';
import { GitlabSettings } from './settings';
import axios from 'axios';

export type GitLabDiscussion = DiscussionSchema;
export type GitLabDiscussionNote = DiscussionNote;
export type GitLabCommit = CommitSchema;
export type GitLabIssue = IssueSchema;
export type GitLabNote = NoteSchema;
export type GitLabUser = Omit<UserSchema, 'created_at'>;
export type GitLabMilestone = MilestoneSchema;
export type GitLabMergeRequest = MergeRequestSchema;
export interface GitLabMergeRequestDiffRefs {
  baseSha: string | null;
  headSha: string | null;
}

export class GitlabHelper {
  // Wait for this issue to be resolved
  // https://github.com/jdalrymple/gitbeaker/issues/793
  gitlabApi: InstanceType<typeof Gitlab>;

  gitlabUrl?: string;
  gitlabToken: string;
  gitlabProjectId: number;
  archived?: boolean;
  sessionCookie: string;

  host: string;
  projectPath?: string;
  allBranches: any;

  constructor(
    gitlabApi: InstanceType<typeof Gitlab>,
    gitlabSettings: GitlabSettings
  ) {
    this.gitlabApi = gitlabApi;
    this.gitlabUrl = gitlabSettings.url;
    this.gitlabToken = gitlabSettings.token;
    this.gitlabProjectId = gitlabSettings.projectId;
    this.host = gitlabSettings.url ? gitlabSettings.url : 'https://gitlab.com';
    this.host = this.host.endsWith('/')
      ? this.host.substring(0, this.host.length - 1)
      : this.host;
    this.archived = gitlabSettings.listArchivedProjects ?? true;
    this.sessionCookie = gitlabSettings.sessionCookie;
    this.allBranches = null;
  }

  /**
   * Normalizes a SHA-like value from API payloads.
   */
  private normalizeSha(value: unknown): string | null {
    if (!value || typeof value !== 'string') return null;
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  }

  /**
   * Throws for critical API statuses that should stop migration immediately.
   */
  private throwIfCriticalStatus(err: any, context: string): void {
    const status =
      (err && err.status) ||
      (err && err.response && err.response.status) ||
      (err && err.cause && err.cause.response && err.cause.response.status);

    if (status === 401 || status === 403 || status === 429) {
      console.error(
        `[force-pr] ${context} failed with status ${status}. This is a hard stop (auth/permission/rate-limit).`
      );
      throw err;
    }
  }

  /**
   * List all projects that the GitLab user is associated with.
   */
  async listProjects() {
    try {
      let projects;
      if (this.archived) {
        projects = await this.gitlabApi.Projects.all({ membership: true });
      } else {
        projects = await this.gitlabApi.Projects.all({ membership: true, archived: this.archived });
      }

      // print each project with info
      for (let project of projects) {
        console.log(
          project.id.toString(),
          '\t',
          project.name,
          '\t--\t',
          project['description']
        );
      }

      // instructions for user
      console.log('\n\n');
      console.log(
        'Select which project ID should be transported to github. Edit the settings.js accordingly. (gitlab.projectID)'
      );
      console.log('\n\n');
    } catch (err) {
      console.error('An Error occured while fetching all GitLab projects:');
      console.error(err);
    }
  }

  /**
   * Stores project path in a field
   */
  async registerProjectPath(project_d: number) {
    try {
      const project = await this.gitlabApi.Projects.show(project_d);
      this.projectPath = project['path_with_namespace'];
    } catch (err) {
      console.error('An Error occured while fetching all GitLab projects:');
      console.error(err);
    }
  }

  /**
   * Gets all notes for a given issue.
   */
  async getIssueNotes(issueIid: number): Promise<GitLabNote[]> {
    try {
      return await this.gitlabApi.IssueNotes.all(
        this.gitlabProjectId,
        issueIid,
        {}
      );
    } catch (err) {
      console.error(`Could not fetch notes for GitLab issue #${issueIid}.`);
      return [];
    }
  }

  /**
   * Gets attachment using http get
   */
  async getAttachment(relurl: string) {
    try {
      const attachmentUrl = this.host + '/-/project/' + this.gitlabProjectId + relurl;
      const data = (
        await axios.get(attachmentUrl, {
          responseType: 'arraybuffer',
          headers: {
            // HACK: work around GitLab's API lack of GET for attachments
            // See https://gitlab.com/gitlab-org/gitlab/-/issues/24155
            Cookie: `_gitlab_session=${this.sessionCookie}`,
          },
        })
      ).data;
      return Buffer.from(data, 'binary');
    } catch (err) {
      console.error(`Could not download attachment ${relurl}: ${err.response.statusText}`);
      console.error('Is your session cookie still valid?');
      return null;
    }
  }

  /**
   * Gets all branches.
   */
  async getAllBranches() {
    if (!this.allBranches) {
      this.allBranches = await this.gitlabApi.Branches.all(
        this.gitlabProjectId
      );
    }
    return this.allBranches as any[];
  }

  async getMergeRequestApprovals(mergeRequestIid: number): Promise<string[]> {
    try {
      let approvals = await this.gitlabApi.MergeRequestApprovals.configuration(
        this.gitlabProjectId,
        {
          mergerequestIid: mergeRequestIid,
        },
      );
      if (approvals.approved_by) {
        return approvals.approved_by.map(user => user.user.username);
      }
      
      console.log(`No approvals found for GitLab merge request !${mergeRequestIid}.`)
    } catch (err) {
      console.error(
        `Could not fetch approvals for GitLab merge request !${mergeRequestIid}: ${err}`
      );
      throw err;
    }
    return [];
  }

  /**
   * Gets all notes for a given merge request.
   */
  async getAllMergeRequestNotes(pullRequestIid: number): Promise<GitLabNote[]> {
    try {
      return this.gitlabApi.MergeRequestNotes.all(
        this.gitlabProjectId,
        pullRequestIid,
        {}
      );
    } catch (err) {
      console.error(
        `Could not fetch notes for GitLab merge request #${pullRequestIid}.`
      );
      return [];
    }
  }

  /**
   * Gets all notes for a given merge request.
   */
  async getAllMergeRequestDiscussions(pullRequestIid: number): Promise<GitLabDiscussion[]> {
    try {
      return this.gitlabApi.MergeRequestDiscussions.all(
        this.gitlabProjectId,
        pullRequestIid,
        {}
      );
    } catch (err) {
      console.error(
        `Could not fetch notes for GitLab merge request #${pullRequestIid}.`
      );
      return [];
    }
  }

  /**
   * Gets all commits for a given merge request.
   */
  async getAllMergeRequestCommits(pullRequestIid: number): Promise<GitLabCommit[]> {
    try {
      return this.gitlabApi.MergeRequests.commits(
        this.gitlabProjectId,
        pullRequestIid,
        {}
      );
    } catch (err) {
      this.throwIfCriticalStatus(err, `fetch commits for GitLab MR !${pullRequestIid}`);
      console.error(
        `Could not fetch commits for GitLab merge request #${pullRequestIid}.`
      );
      return [];
    }
  }

  /**
   * Gets best-effort diff references (base/head SHA) for a merge request.
   * It first reads merge request details and then falls back to the versions API.
   */
  async getMergeRequestDiffRefs(
    mergeRequestIid: number
  ): Promise<GitLabMergeRequestDiffRefs> {
    let baseSha: string | null = null;
    let headSha: string | null = null;

    try {
      const mr = (await this.gitlabApi.MergeRequests.show(
        this.gitlabProjectId,
        mergeRequestIid
      )) as any;
      const diffRefs = mr && mr.diff_refs ? mr.diff_refs : {};

      baseSha = this.normalizeSha(diffRefs.base_sha) || this.normalizeSha(mr.base_sha);
      headSha =
        this.normalizeSha(diffRefs.head_sha) ||
        this.normalizeSha(mr.sha) ||
        this.normalizeSha(mr.head_sha);
    } catch (err) {
      this.throwIfCriticalStatus(err, `read merge request details for !${mergeRequestIid}`);
      console.warn(
        `Could not read merge request details for !${mergeRequestIid}; falling back to versions API.`
      );
      console.warn(err);
    }

    if (baseSha && headSha) {
      return { baseSha, headSha };
    }

    try {
      const response = await axios.get(
        `${this.host}/api/v4/projects/${this.gitlabProjectId}/merge_requests/${mergeRequestIid}/versions`,
        {
          headers: {
            'PRIVATE-TOKEN': this.gitlabToken,
          },
        }
      );

      const versions = Array.isArray(response.data) ? response.data : [];
      const latestVersion = versions.length > 0 ? versions[versions.length - 1] : null;
      const diffRefs = latestVersion && latestVersion.diff_refs ? latestVersion.diff_refs : {};

      if (!baseSha) {
        baseSha =
          this.normalizeSha(diffRefs.base_sha) ||
          this.normalizeSha(latestVersion && latestVersion.base_commit_sha);
      }
      if (!headSha) {
        headSha =
          this.normalizeSha(diffRefs.head_sha) ||
          this.normalizeSha(latestVersion && latestVersion.head_commit_sha);
      }
    } catch (err) {
      this.throwIfCriticalStatus(err, `read merge request versions for !${mergeRequestIid}`);
      console.warn(
        `Could not read merge request versions for !${mergeRequestIid}; base/head sha may be unavailable.`
      );
      console.warn(err);
    }

    return { baseSha, headSha };
  }
}
