import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { ReadableStream } from 'node:stream/web';
import { styleText } from 'node:util';

import {
  PublisherBase,
  PublisherOptions,
} from '@electron-forge/publisher-base';
import { ForgeMakeResult } from '@electron-forge/shared-types';
import { RequestError } from '@octokit/request-error';
import { GetResponseDataTypeFromEndpointMethod } from '@octokit/types';
import debug from 'debug';
import mime from 'mime-types';

import { PublisherGitHubConfig } from './Config.js';
import GitHub from './util/github.js';
import NoReleaseError from './util/no-release-error.js';

import type { Octokit } from '@octokit/rest';

const d = debug('electron-forge:publisher:github');

interface GitHubRelease {
  tag_name: string;
  assets: {
    name: string;
  }[];
  upload_url: string;
}

type OctokitRelease = GetResponseDataTypeFromEndpointMethod<
  Octokit['repos']['getRelease']
>;
type OctokitReleaseAsset = GetResponseDataTypeFromEndpointMethod<
  Octokit['repos']['updateReleaseAsset']
>;

interface UploadCounters {
  uploaded: number;
  skipped: number;
}

// Streams a file as the request body so that byte-level upload progress can be
// tracked. Octokit passes the body straight to `fetch`, which streams a
// ReadableStream body (with `duplex: 'half'`), invoking `onProgress` with the
// size of each chunk as it is sent.
function progressStream(
  filePath: string,
  onProgress: (bytes: number) => void,
): ReadableStream<Uint8Array> {
  // Pull-based so chunks are only read (and counted) as `fetch` writes them to
  // the socket, keeping the reported progress close to the real upload rate.
  const source = createReadStream(filePath);
  const iterator = source[Symbol.asyncIterator]();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { done, value } = await iterator.next();
      if (done) {
        controller.close();
        return;
      }
      onProgress(value.byteLength);
      controller.enqueue(new Uint8Array(value));
    },
    cancel() {
      source.destroy();
    },
  });
}

export default class PublisherGitHub extends PublisherBase<PublisherGitHubConfig> {
  name = 'github';

  // Releases we already found or created in this process, keyed by tag name.
  // GitHub's "list releases" API is eventually consistent, so a release
  // created moments ago (e.g. by a previous restored dry run) may be missing
  // from the listing, which would cause a duplicate release to be created.
  private knownReleases = new Map<string, OctokitRelease>();

  // Base delay between upload retries; retries back off exponentially. Kept
  // as a property so tests can shorten the wait.
  protected retryDelayMs = 1000;

  async publish({
    makeResults,
    setStatusLine,
  }: PublisherOptions): Promise<void> {
    const { config } = this;

    const perReleaseArtifacts: {
      [version: string]: ForgeMakeResult[];
    } = {};

    for (const makeResult of makeResults) {
      const release = makeResult.packageJSON.version;
      if (!perReleaseArtifacts[release]) {
        perReleaseArtifacts[release] = [];
      }
      perReleaseArtifacts[release].push(makeResult);
    }

    if (
      !(
        config.repository &&
        typeof config.repository === 'object' &&
        config.repository.owner &&
        config.repository.name
      )
    ) {
      throw new Error(
        'In order to publish to GitHub, you must set the "repository.owner" and "repository.name" properties in your Forge config. See the docs for more info',
      );
    }

    const github = new GitHub(config.authToken, true, config.octokitOptions);
    github.getGitHub();

    for (const releaseVersion of Object.keys(perReleaseArtifacts)) {
      const artifacts = perReleaseArtifacts[releaseVersion];
      const releaseName = `${config.tagPrefix ?? 'v'}${releaseVersion}`;

      // Validate every artifact before touching the GitHub API. A missing or
      // empty file used to fail halfway through the uploads, leaving an empty
      // release or a release with only some of its platforms published.
      const artifactPaths = artifacts.flatMap((artifact) => artifact.artifacts);
      const artifactSizes = await this.validateArtifacts(artifactPaths);
      const totalBytes = artifactSizes.reduce((sum, size) => sum + size, 0);

      setStatusLine(`Searching for target release: ${releaseName}`);
      const { release, created: releaseCreatedInThisCall } =
        await this.findOrCreateRelease(github, releaseName);
      // The release may be reused by later `publish()` calls in this process,
      // so its asset list is kept in sync with what we upload and delete below.
      const assets = release.assets;
      this.knownReleases.set(releaseName, release);

      let uploadedBytes = 0;
      let uploaded = 0;
      const counters: UploadCounters = { uploaded: 0, skipped: 0 };
      // Assets this call actually uploaded, so they can be rolled back if a
      // later upload fails. Pre-existing assets are never touched.
      const uploadedThisCall: OctokitReleaseAsset[] = [];
      // Names claimed by an upload in this call. Several make results can
      // share a file name (e.g. `RELEASES.json` for each macOS architecture),
      // and a release can only hold one asset per name, so the first one wins.
      const claimedNames = new Set<string>();

      const updateUploadStatus = () => {
        const percent = totalBytes
          ? Math.floor((uploadedBytes / totalBytes) * 100)
          : 100;
        setStatusLine(
          `Uploading distributables to ${releaseName} (${uploaded}/${artifactPaths.length}, ${percent}%)`,
        );
      };
      updateUploadStatus();

      // Report byte-level upload progress by streaming the file to Octokit and
      // counting bytes as `fetch` pulls them from the stream (throttled to avoid
      // spamming the task output on every chunk).
      let lastStatusAt = 0;
      const reportProgress = (bytes: number) => {
        uploadedBytes += bytes;
        const now = Date.now();
        if (now - lastStatusAt >= 100) {
          lastStatusAt = now;
          updateUploadStatus();
        }
      };

      // Upload sequentially rather than through Promise.all: a release can only
      // hold one asset per name, so parallel uploads of same-named artifacts
      // raced each other and one lost with a 422. Sequential uploads also make
      // the retry and rollback bookkeeping deterministic.
      for (let index = 0; index < artifactPaths.length; index += 1) {
        const artifactPath = artifactPaths[index];
        const artifactName = path.basename(artifactPath);
        const sanitizedArtifactName = GitHub.sanitizeName(artifactName);
        const skip = () => {
          counters.skipped += 1;
          uploaded += 1;
          // Count skipped assets as fully uploaded so the percentage still totals 100%.
          reportProgress(artifactSizes[index]);
          updateUploadStatus();
        };

        if (claimedNames.has(sanitizedArtifactName)) {
          d(
            `skipping ${artifactPath}: another artifact named ${sanitizedArtifactName} is already being uploaded`,
          );
          skip();
          continue;
        }
        claimedNames.add(sanitizedArtifactName);

        const existingAsset = assets.find(
          (item: OctokitReleaseAsset) => item.name === sanitizedArtifactName,
        );
        if (existingAsset !== undefined) {
          if (config.force === true) {
            await github.getGitHub().repos.deleteReleaseAsset({
              owner: config.repository.owner,
              repo: config.repository.name,
              asset_id: existingAsset.id,
            });
            assets.splice(assets.indexOf(existingAsset), 1);
          } else {
            // An asset with this name already exists on the release. Uploading
            // it again would either be rejected or silently overwrite a file a
            // previous run published, so skip it unless `force` is set.
            d(
              `skipping ${artifactPath}: an asset named ${sanitizedArtifactName} already exists on ${releaseName}`,
            );
            skip();
            continue;
          }
        }

        try {
          const result = await this.uploadAssetWithRetries({
            github,
            release,
            artifactPath,
            artifactName,
            artifactSize: artifactSizes[index],
            reportProgress,
          });
          if (result === 'already-exists') {
            d(
              `asset named ${sanitizedArtifactName} appeared on ${releaseName} during upload; treating it as already published`,
            );
            skip();
            continue;
          }
          assets.push(result);
          uploadedThisCall.push(result);
          if (result.name !== sanitizedArtifactName) {
            // There's definitely a bug with GitHub.sanitizeName
            console.warn(
              styleText('yellow', '⚠'),
              styleText(
                'yellow',
                `Expected artifact's name to be '${sanitizedArtifactName}' - got '${result.name}'`,
              ),
            );
          }
        } catch (err) {
          const rolledBack = await this.rollback({
            github,
            release,
            releaseName,
            releaseCreatedInThisCall,
            uploadedThisCall,
          });
          const rollbackNote =
            rolledBack === 'kept'
              ? 'Assets already uploaded were left in place (onUploadFailure: "keep").'
              : `${uploadedThisCall.length} asset(s) uploaded by this run were rolled back.`;
          throw new Error(
            `Failed to upload '${artifactName}' to GitHub release '${releaseName}' after every retry. ` +
              `${rollbackNote} Fix the underlying error and run the release again.`,
            { cause: err },
          );
        }

        counters.uploaded += 1;
        uploaded += 1;
        updateUploadStatus();
      }

      const summary =
        `Published to GitHub release '${releaseName}': ` +
        `${counters.uploaded} uploaded, ${counters.skipped} skipped, ` +
        `${artifactPaths.length} total`;
      setStatusLine(summary);
      console.log(styleText('green', '✓'), summary);
    }
  }

  // Stat every artifact and make sure it is a non-empty file. Runs before the
  // release is looked up or created so that bad input can never leave an empty
  // release behind on GitHub.
  private async validateArtifacts(artifactPaths: string[]): Promise<number[]> {
    return Promise.all(
      artifactPaths.map(async (artifactPath) => {
        let stats;
        try {
          stats = await fs.stat(artifactPath);
        } catch {
          throw new Error(
            `Cannot publish '${artifactPath}': the file does not exist. Check that the make output is available before running the release.`,
          );
        }
        if (!stats.isFile()) {
          throw new Error(
            `Cannot publish '${artifactPath}': expected a file but found a directory`,
          );
        }
        if (stats.size === 0) {
          throw new Error(
            `Cannot publish '${artifactPath}': the file is empty, so uploading it would create a broken release asset`,
          );
        }
        return stats.size;
      }),
    );
  }

  private async findOrCreateRelease(
    github: GitHub,
    releaseName: string,
  ): Promise<{ release: OctokitRelease; created: boolean }> {
    const { config } = this;
    const cached = this.knownReleases.get(releaseName);
    if (cached) {
      return { release: cached, created: false };
    }

    let release: OctokitRelease | undefined;
    try {
      release = (
        await github.getGitHub().repos.listReleases({
          owner: config.repository.owner,
          repo: config.repository.name,
          per_page: 100,
        })
      ).data.find(
        (testRelease: GitHubRelease) => testRelease.tag_name === releaseName,
      );
      if (!release) {
        throw new NoReleaseError(404);
      }
      return { release, created: false };
    } catch (err) {
      if (err instanceof NoReleaseError && err.code === 404) {
        // Release does not exist, let's make it
        const created = (
          await github.getGitHub().repos.createRelease({
            owner: config.repository.owner,
            repo: config.repository.name,
            tag_name: releaseName,
            name: releaseName,
            draft: config.draft !== false,
            prerelease: config.prerelease === true,
            generate_release_notes: config.generateReleaseNotes === true,
          })
        ).data;
        return { release: created, created: true };
      }
      // Unknown error
      throw err;
    }
  }

  // Upload one asset, retrying transient failures. A 422 `already_exists` is
  // not retried: another (likely concurrent) run already published the asset,
  // so the caller counts it as skipped and the release run can continue.
  private async uploadAssetWithRetries({
    github,
    release,
    artifactPath,
    artifactName,
    artifactSize,
    reportProgress,
  }: {
    github: GitHub;
    release: OctokitRelease;
    artifactPath: string;
    artifactName: string;
    artifactSize: number;
    reportProgress: (bytes: number) => void;
  }): Promise<OctokitReleaseAsset | 'already-exists'> {
    const maxAttempts = Math.max(0, this.config.uploadRetries ?? 2) + 1;
    let attempt = 0;
    // The progress stream is consumed by `fetch`, so a fresh one is needed for
    // every attempt.
    while (true) {
      attempt += 1;
      // Bytes the current attempt has reported; rewound on failure so a retry
      // doesn't count the same bytes twice and inflate the percentage past 100%.
      let attemptBytes = 0;
      const attemptProgress = (bytes: number) => {
        attemptBytes += bytes;
        reportProgress(bytes);
      };
      try {
        const { data: uploadedAsset } = await github
          .getGitHub()
          .repos.uploadReleaseAsset({
            owner: this.config.repository.owner,
            repo: this.config.repository.name,
            release_id: release.id,
            url: release.upload_url,
            // https://github.com/octokit/rest.js/issues/1645
            data: progressStream(
              artifactPath,
              attemptProgress,
            ) as unknown as string,
            headers: {
              'content-type':
                mime.lookup(artifactPath) || 'application/octet-stream',
              'content-length': artifactSize,
            },
            name: artifactName,
          });
        return uploadedAsset;
      } catch (err) {
        if (
          err instanceof RequestError &&
          err.status === 422 &&
          // oxlint-disable-next-line typescript/no-explicit-any
          (err.response?.data as any)?.errors?.[0].code === 'already_exists'
        ) {
          console.error(
            `Asset with name '${artifactName}' already exists - there may be a bug with Forge's GitHub.sanitizeName util`,
          );
          return 'already-exists';
        }
        if (attempt >= maxAttempts) {
          throw err;
        }
        reportProgress(-attemptBytes);
        const delayMs = this.retryDelayMs * 2 ** (attempt - 1);
        d(
          `upload of '${artifactName}' failed (attempt ${attempt}/${maxAttempts}), retrying in ${delayMs}ms`,
          err,
        );
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    }
  }

  // Undo everything this publish call added when an upload fails after all
  // retries. Best effort: a failed cleanup is logged, never thrown, so the
  // original upload error reaches the caller. A release this call created that
  // now holds no assets is deleted too, so re-running the release starts from
  // a clean slate instead of producing an empty release. Returns what happened
  // so the caller can phrase its error message accurately.
  private async rollback({
    github,
    release,
    releaseName,
    releaseCreatedInThisCall,
    uploadedThisCall,
  }: {
    github: GitHub;
    release: OctokitRelease;
    releaseName: string;
    releaseCreatedInThisCall: boolean;
    uploadedThisCall: OctokitReleaseAsset[];
  }): Promise<'rolled-back' | 'kept'> {
    const { config } = this;
    if (
      config.onUploadFailure !== undefined &&
      config.onUploadFailure !== 'rollback'
    ) {
      d(
        `rollback skipped for ${releaseName}: onUploadFailure is '${config.onUploadFailure}'`,
      );
      return 'kept';
    }

    const rolledBackIds = new Set<number>();
    for (const asset of uploadedThisCall) {
      try {
        await github.getGitHub().repos.deleteReleaseAsset({
          owner: config.repository.owner,
          repo: config.repository.name,
          asset_id: asset.id,
        });
        rolledBackIds.add(asset.id);
        d(`rolled back asset '${asset.name}' (id ${asset.id})`);
      } catch (err) {
        console.warn(
          styleText('yellow', '⚠'),
          styleText(
            'yellow',
            `Could not roll back asset '${asset.name}' from release '${releaseName}': ${err instanceof Error ? err.message : String(err)}`,
          ),
        );
      }
    }

    const remainingAssets = release.assets.filter(
      (asset) => !rolledBackIds.has(asset.id),
    );
    if (releaseCreatedInThisCall && remainingAssets.length === 0) {
      try {
        await github.getGitHub().repos.deleteRelease({
          owner: config.repository.owner,
          repo: config.repository.name,
          release_id: release.id,
        });
        this.knownReleases.delete(releaseName);
        d(`removed empty release '${releaseName}' created by this run`);
      } catch (err) {
        console.warn(
          styleText('yellow', '⚠'),
          styleText(
            'yellow',
            `Could not remove empty release '${releaseName}': ${err instanceof Error ? err.message : String(err)}`,
          ),
        );
      }
    }
    return 'rolled-back';
  }
}

export { PublisherGitHub, PublisherGitHubConfig };
export type { GitHubRepository } from './Config.ts';
