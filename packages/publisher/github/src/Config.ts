import type { OctokitOptions } from '@octokit/core';

export interface GitHubRepository {
  /**
   * The name of your repository
   */
  name: string;
  /**
   * The owner of your repository, this is either your username or the name of
   * the organization that owns the repository.
   */
  owner: string;
}

export interface PublisherGitHubConfig {
  /**
   * Details that identify your repository (name and owner)
   */
  repository: GitHubRepository;
  /**
   * An authorization token with permission to upload releases to this
   * repository.
   *
   * You can set the GITHUB_TOKEN environment variable if you don't want to hard
   * code this into your config.
   */
  authToken?: string;
  /**
   * This options object is directly passed to \@octokit/rest so you can
   * customize any of the options that module uses.  This is particularly
   * helpful for publishing to GitHub Enterprise servers.
   */
  octokitOptions?: OctokitOptions;
  /**
   * Whether or not this release should be tagged as a prerelease
   */
  prerelease?: boolean;
  /**
   * Whether or not this release should be tagged as a draft
   */
  draft?: boolean;
  /**
   * Prepended to the package version to determine the release name (default "v")
   */
  tagPrefix?: string;
  /**
   * Re-upload the new asset if you upload an asset with the same filename as existing asset
   */
  force?: boolean;
  /**
   * Whether to automatically generate release notes for the release
   */
  generateReleaseNotes?: boolean;
  /**
   * Number of times to retry a failed asset upload before giving up. Each
   * retry re-uploads the whole asset, so an upload interrupted partway
   * through resumes the release run on the next attempt instead of leaving
   * a half-published release behind. Defaults to 2.
   */
  uploadRetries?: number;
  /**
   * What to do with the assets uploaded during this publish call when an
   * upload fails after every retry. Defaults to `"rollback"`, which deletes
   * the assets this call uploaded (and the release itself when this call
   * created it and it holds no other assets), so a failed multi-platform
   * publish can be re-run cleanly. Set to `"keep"` to leave them in place
   * for a manual follow-up run.
   */
  onUploadFailure?: 'rollback' | 'keep';
}
