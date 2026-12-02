import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { ForgeMakeResult } from '@electron-forge/shared-types';
import { RequestError } from '@octokit/request-error';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PublisherGitHub } from '../src/PublisherGitHub';

import type { PublisherOptions } from '@electron-forge/publisher-base';

const { mockOctokit } = vi.hoisted(() => ({
  mockOctokit: {
    repos: {
      listReleases: vi.fn(),
      createRelease: vi.fn(),
      uploadReleaseAsset: vi.fn(),
      deleteReleaseAsset: vi.fn(),
      deleteRelease: vi.fn(),
    },
  },
}));

vi.mock('../src/util/github', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../src/util/github')>();
  class MockGitHub extends mod.default {
    getGitHub() {
      return mockOctokit as unknown as ReturnType<
        InstanceType<typeof mod.default>['getGitHub']
      >;
    }
  }
  return { ...mod, default: MockGitHub };
});

describe('PublisherGitHub', () => {
  let tmpDir: string;

  // Artifacts are written to a directory per arch so that make results for
  // different arches can contain files with the same name
  const makeResultFor = async (
    artifactNames: string | string[],
    arch = 'x64',
  ): Promise<ForgeMakeResult> => {
    const archDir = path.resolve(tmpDir, arch);
    await fs.mkdir(archDir, { recursive: true });
    const artifacts = await Promise.all(
      [artifactNames].flat().map(async (artifactName) => {
        const artifactPath = path.resolve(archDir, artifactName);
        await fs.writeFile(artifactPath, 'fake-artifact');
        return artifactPath;
      }),
    );
    return {
      artifacts,
      packageJSON: { version: '1.0.0' },
      platform: 'darwin',
      arch,
    };
  };

  const publishResults = async (
    publisher: PublisherGitHub,
    makeResults: ForgeMakeResult[],
  ) => {
    await publisher.publish({
      dir: tmpDir,
      makeResults,
      setStatusLine: vi.fn(),
    } as unknown as PublisherOptions);
  };

  const publishFor = async (
    publisher: PublisherGitHub,
    artifactName: string,
  ) => {
    await publishResults(publisher, [await makeResultFor(artifactName)]);
  };

  const uploadedNames = () =>
    mockOctokit.repos.uploadReleaseAsset.mock.calls.map(([args]) => args.name);

  const publisherWithNoRetryDelay = (config = {}) => {
    const publisher = new PublisherGitHub({
      repository: { owner: 'my-owner', name: 'my-repo' },
      authToken: 'fake-token',
      ...config,
    });
    // Keep retry tests fast and deterministic
    (publisher as unknown as { retryDelayMs: number }).retryDelayMs = 0;
    return publisher;
  };

  beforeEach(async () => {
    // Ensure the spec does not depend on ambient credentials — CI runners
    // have no GITHUB_TOKEN, so the publisher must rely on config.authToken
    vi.stubEnv('GITHUB_TOKEN', '');
    tmpDir = await fs.mkdtemp(
      path.resolve(os.tmpdir(), 'forge-publisher-github-'),
    );
    // Simulate GitHub's eventually consistent "list releases" API by never
    // returning the release created moments earlier in the same process
    mockOctokit.repos.listReleases.mockResolvedValue({ data: [] });
    mockOctokit.repos.createRelease.mockResolvedValue({
      data: {
        id: 123,
        tag_name: 'v1.0.0',
        upload_url: 'https://example.com/upload',
        assets: [],
      },
    });
    let nextAssetId = 1;
    mockOctokit.repos.uploadReleaseAsset.mockImplementation(
      async ({ name }: { name: string }) => ({
        data: { id: nextAssetId++, name },
      }),
    );
    mockOctokit.repos.deleteReleaseAsset.mockResolvedValue({});
    mockOctokit.repos.deleteRelease.mockResolvedValue({});
  });

  afterEach(async () => {
    vi.clearAllMocks();
    vi.unstubAllEnvs();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('does not create a duplicate release when publishing multiple dry runs for the same version', async () => {
    const publisher = new PublisherGitHub({
      repository: { owner: 'my-owner', name: 'my-repo' },
      draft: true,
      authToken: 'fake-token',
    });

    await publishFor(publisher, 'app-1.0.0-darwin.zip');
    await publishFor(publisher, 'app-1.0.0-win32.zip');

    expect(mockOctokit.repos.createRelease).toHaveBeenCalledOnce();
    expect(mockOctokit.repos.uploadReleaseAsset).toHaveBeenCalledTimes(2);
    for (const [args] of mockOctokit.repos.uploadReleaseAsset.mock.calls) {
      expect(args.release_id).toEqual(123);
    }
  });

  describe('artifacts with the same name', () => {
    const newPublisher = (force?: boolean) =>
      new PublisherGitHub({
        repository: { owner: 'my-owner', name: 'my-repo' },
        authToken: 'fake-token',
        force,
      });

    it('skips an artifact uploaded by an earlier make run', async () => {
      const publisher = newPublisher();

      await publishResults(publisher, [
        await makeResultFor(['app-arm64.zip', 'RELEASES.json'], 'arm64'),
      ]);
      await publishResults(publisher, [
        await makeResultFor(['app-x64.zip', 'RELEASES.json'], 'x64'),
      ]);

      expect(uploadedNames()).toEqual([
        'app-arm64.zip',
        'RELEASES.json',
        'app-x64.zip',
      ]);
    });

    it('uploads only the first of several artifacts in one make run', async () => {
      const publisher = newPublisher();

      await publishResults(publisher, [
        await makeResultFor(['app-arm64.zip', 'RELEASES.json'], 'arm64'),
        await makeResultFor(['app-x64.zip', 'RELEASES.json'], 'x64'),
      ]);

      expect(uploadedNames()).toEqual([
        'app-arm64.zip',
        'RELEASES.json',
        'app-x64.zip',
      ]);
    });

    it('replaces the asset uploaded by an earlier make run with force', async () => {
      const publisher = newPublisher(true);

      await publishResults(publisher, [
        await makeResultFor('RELEASES.json', 'arm64'),
      ]);
      await publishResults(publisher, [
        await makeResultFor('RELEASES.json', 'x64'),
      ]);
      await publishResults(publisher, [
        await makeResultFor('RELEASES.json', 'universal'),
      ]);

      expect(uploadedNames()).toEqual([
        'RELEASES.json',
        'RELEASES.json',
        'RELEASES.json',
      ]);
      // Each run deletes the asset the previous run uploaded
      expect(
        mockOctokit.repos.deleteReleaseAsset.mock.calls.map(
          ([args]) => args.asset_id,
        ),
      ).toEqual([1, 2]);
    });
  });

  describe('preflight validation', () => {
    it('fails before creating a release when an artifact does not exist', async () => {
      const publisher = publisherWithNoRetryDelay();
      const makeResult = await makeResultFor('app-1.0.0-darwin.zip');
      await fs.rm(makeResult.artifacts[0]);

      await expect(publishResults(publisher, [makeResult])).rejects.toThrow(
        /does not exist/,
      );

      expect(mockOctokit.repos.createRelease).not.toHaveBeenCalled();
      expect(mockOctokit.repos.uploadReleaseAsset).not.toHaveBeenCalled();
    });

    it('fails before creating a release when an artifact is empty', async () => {
      const publisher = publisherWithNoRetryDelay();
      const makeResult = await makeResultFor('app-1.0.0-darwin.zip');
      await fs.writeFile(makeResult.artifacts[0], '');

      await expect(publishResults(publisher, [makeResult])).rejects.toThrow(
        /empty/,
      );

      expect(mockOctokit.repos.createRelease).not.toHaveBeenCalled();
    });

    it('rejects a directory path instead of an artifact file', async () => {
      const publisher = publisherWithNoRetryDelay();
      const makeResult = await makeResultFor('app-1.0.0-darwin.zip');
      const dirPath = path.resolve(tmpDir, 'not-a-file');
      await fs.mkdir(dirPath);
      makeResult.artifacts = [dirPath];

      await expect(publishResults(publisher, [makeResult])).rejects.toThrow(
        /expected a file/,
      );
      expect(mockOctokit.repos.createRelease).not.toHaveBeenCalled();
    });
  });

  describe('upload retries', () => {
    it('retries a transient upload failure and then succeeds', async () => {
      const publisher = publisherWithNoRetryDelay({ uploadRetries: 2 });
      mockOctokit.repos.uploadReleaseAsset
        .mockRejectedValueOnce(new Error('network reset'))
        .mockRejectedValueOnce(new Error('socket hang up'))
        .mockImplementationOnce(async ({ name }) => ({
          data: { id: 99, name },
        }));

      await publishFor(publisher, 'app-1.0.0-darwin.zip');

      expect(mockOctokit.repos.uploadReleaseAsset).toHaveBeenCalledTimes(3);
      expect(mockOctokit.repos.deleteReleaseAsset).not.toHaveBeenCalled();
    });

    it('does not retry a 422 already_exists and counts the asset as skipped', async () => {
      const publisher = publisherWithNoRetryDelay();
      const alreadyExists = new RequestError('Validation Failed', 422, {
        request: {
          method: 'POST',
          url: 'https://example.com/upload',
          headers: { authorization: 'token fake-token' },
        },
        response: {
          status: 422,
          url: 'https://example.com/upload',
          headers: {},
          data: {
            errors: [{ code: 'already_exists' }],
          },
        },
      });
      mockOctokit.repos.uploadReleaseAsset.mockRejectedValueOnce(alreadyExists);

      await publishFor(publisher, 'app-1.0.0-darwin.zip');

      expect(mockOctokit.repos.uploadReleaseAsset).toHaveBeenCalledOnce();
      expect(mockOctokit.repos.deleteReleaseAsset).not.toHaveBeenCalled();
    });
  });

  describe('failure rollback', () => {
    it('deletes the assets this run uploaded and the empty release it created', async () => {
      const publisher = publisherWithNoRetryDelay({ uploadRetries: 0 });
      mockOctokit.repos.uploadReleaseAsset
        .mockImplementationOnce(async ({ name }) => ({
          data: { id: 10, name },
        }))
        .mockImplementationOnce(async ({ name }) => ({
          data: { id: 11, name },
        }))
        .mockRejectedValueOnce(new Error('disk full on GitHub'));

      await expect(
        publishResults(publisher, [
          await makeResultFor(['a.zip', 'b.zip', 'c.zip'], 'x64'),
        ]),
      ).rejects.toThrow(/Failed to upload 'c\.zip'/);

      expect(
        mockOctokit.repos.deleteReleaseAsset.mock.calls.map(
          ([args]) => args.asset_id,
        ),
      ).toEqual([10, 11]);
      expect(mockOctokit.repos.deleteRelease).toHaveBeenCalledWith({
        owner: 'my-owner',
        repo: 'my-repo',
        release_id: 123,
      });
    });

    it('keeps a pre-existing release in place even when all its new assets roll back', async () => {
      const publisher = publisherWithNoRetryDelay({ uploadRetries: 0 });
      mockOctokit.repos.listReleases.mockResolvedValue({
        data: [
          {
            id: 123,
            tag_name: 'v1.0.0',
            upload_url: 'https://example.com/upload',
            assets: [{ id: 5, name: 'old-asset.zip' }],
          },
        ],
      });
      mockOctokit.repos.uploadReleaseAsset
        .mockImplementationOnce(async ({ name }) => ({
          data: { id: 10, name },
        }))
        .mockRejectedValueOnce(new Error('boom'));

      await expect(
        publishResults(publisher, [
          await makeResultFor(['new-a.zip', 'new-b.zip'], 'x64'),
        ]),
      ).rejects.toThrow();

      expect(mockOctokit.repos.createRelease).not.toHaveBeenCalled();
      expect(
        mockOctokit.repos.deleteReleaseAsset.mock.calls.map(
          ([args]) => args.asset_id,
        ),
      ).toEqual([10]);
      expect(mockOctokit.repos.deleteRelease).not.toHaveBeenCalled();
    });

    it('leaves uploaded assets in place when onUploadFailure is "keep"', async () => {
      const publisher = publisherWithNoRetryDelay({
        uploadRetries: 0,
        onUploadFailure: 'keep',
      });
      mockOctokit.repos.uploadReleaseAsset
        .mockImplementationOnce(async ({ name }) => ({
          data: { id: 10, name },
        }))
        .mockRejectedValueOnce(new Error('boom'));

      await expect(
        publishResults(publisher, [
          await makeResultFor(['a.zip', 'b.zip'], 'x64'),
        ]),
      ).rejects.toThrow();

      expect(mockOctokit.repos.deleteReleaseAsset).not.toHaveBeenCalled();
      expect(mockOctokit.repos.deleteRelease).not.toHaveBeenCalled();
    });
  });

  describe('result summary', () => {
    it('reports uploaded and skipped counts through the status line', async () => {
      const publisher = new PublisherGitHub({
        repository: { owner: 'my-owner', name: 'my-repo' },
        authToken: 'fake-token',
      });
      const setStatusLine = vi.fn();
      await publisher.publish({
        dir: tmpDir,
        makeResults: [
          await makeResultFor(['a.zip', 'b.zip'], 'arm64'),
          await makeResultFor(['b.zip', 'c.zip'], 'x64'),
        ],
        setStatusLine,
      } as unknown as PublisherOptions);

      const finalStatus = setStatusLine.mock.calls.at(-1)[0];
      expect(finalStatus).toContain('3 uploaded');
      expect(finalStatus).toContain('1 skipped');
      expect(finalStatus).toContain('v1.0.0');
    });
  });
});
