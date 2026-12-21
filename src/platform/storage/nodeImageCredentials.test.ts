import { beforeEach, describe, expect, it, vi } from 'vitest';

const values = vi.hoisted(() => new Map<string, string>());
vi.mock('expo-secure-store', async () =>
  (await import('../../../tests/helpers/storageMocks')).memorySecureStore(values)
);

import * as SecureStore from 'expo-secure-store';
import {
  beginNodeImageApiKeyAuthorization,
  clearNodeImageApiKey,
  invalidateNodeImageApiKeyAuthorization,
  loadNodeImageApiKeyCredential,
  nodeImageApiKeyUseStatus,
  NODEIMAGE_API_KEY_STORAGE_KEY,
  saveNodeImageApiKeyForGeneration
} from './nodeImageCredentials';

function saveForAlice(
  generation: number,
  value: string,
  isCurrent?: () => boolean,
  onCommit?: (value: string) => boolean
) {
  return saveNodeImageApiKeyForGeneration(generation, value, 'nodeseek:alice', 'nodeseek:alice', isCurrent, onCommit);
}

function pauseFirstWrite(stage: 'before' | 'after', recoveryError?: Error) {
  const paused = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const write = vi.mocked(SecureStore.setItemAsync);
  write.mockImplementationOnce(async (key, value) => {
    if (stage === 'after') values.set(key, value);
    paused.resolve();
    await resume.promise;
    if (stage === 'before') values.set(key, value);
  });
  if (recoveryError) write.mockRejectedValueOnce(recoveryError);
  return { paused, resume };
}

function verifiedValue(apiKey: string, identityKey: string) {
  return JSON.stringify({ apiKey, ownership: { kind: 'verified', identityKey }, version: 1 });
}

function priorCredentials() {
  return [
    { name: 'empty prior storage', priorValue: null },
    {
      name: 'existing prior key',
      priorValue: verifiedValue('previous-key', 'nodeseek:alice')
    }
  ];
}

describe('NodeImage credential persistence', () => {
  beforeEach(() => {
    values.clear();
    vi.resetAllMocks();
  });

  it('keeps a later clear authoritative over an older pending save', async () => {
    const { paused, resume } = pauseFirstWrite('before');
    const generation = beginNodeImageApiKeyAuthorization();
    const saving = saveForAlice(generation, 'late-key');
    await paused.promise;
    const clearing = clearNodeImageApiKey();
    resume.resolve();
    await Promise.all([saving, clearing]);

    expect(values.get(NODEIMAGE_API_KEY_STORAGE_KEY)).toBeUndefined();
  });

  it('restores the prior key when an authorization is canceled during its save', async () => {
    values.set(NODEIMAGE_API_KEY_STORAGE_KEY, 'previous-key');
    const { paused, resume } = pauseFirstWrite('before');

    const generation = beginNodeImageApiKeyAuthorization();
    const saving = saveForAlice(generation, 'late-authorized-key');
    await paused.promise;
    invalidateNodeImageApiKeyAuthorization();
    resume.resolve();
    await saving;

    expect(values.get(NODEIMAGE_API_KEY_STORAGE_KEY)).toBe('previous-key');
  });

  it('waits for cancellation compensation before returning a stored credential', async () => {
    values.set(NODEIMAGE_API_KEY_STORAGE_KEY, 'previous-key');
    const { paused, resume } = pauseFirstWrite('after');
    const generation = beginNodeImageApiKeyAuthorization();
    const saving = saveForAlice(generation, 'canceled-key');
    await paused.promise;
    invalidateNodeImageApiKeyAuthorization();

    const loading = loadNodeImageApiKeyCredential();
    resume.resolve();
    await expect(saving).resolves.toBeUndefined();

    await expect(loading).resolves.toMatchObject({ apiKey: 'previous-key' });
    expect(values.get(NODEIMAGE_API_KEY_STORAGE_KEY)).toBe('previous-key');
  });

  it('repairs a failed cancellation compensation before returning a stored credential', async () => {
    values.set(NODEIMAGE_API_KEY_STORAGE_KEY, 'previous-key');
    const recoveryError = new Error('restore failed');
    const { paused, resume } = pauseFirstWrite('after', recoveryError);
    const generation = beginNodeImageApiKeyAuthorization();
    const saving = saveForAlice(generation, 'canceled-key');
    await paused.promise;
    invalidateNodeImageApiKeyAuthorization();
    resume.resolve();
    await expect(saving).rejects.toBe(recoveryError);

    await expect(loadNodeImageApiKeyCredential()).resolves.toMatchObject({ apiKey: 'previous-key' });
    expect(values.get(NODEIMAGE_API_KEY_STORAGE_KEY)).toBe('previous-key');
  });

  it('rejects a failed repair and lets an explicit clear settle the credential', async () => {
    const { paused, resume } = pauseFirstWrite('after');
    const recoveryError = new Error('delete failed');
    let deleteCount = 0;
    vi.mocked(SecureStore.deleteItemAsync).mockImplementation(async (key) => {
      if (++deleteCount <= 2) throw recoveryError;
      values.delete(key);
    });
    const generation = beginNodeImageApiKeyAuthorization();
    const saving = saveForAlice(generation, 'canceled-key');
    await paused.promise;
    invalidateNodeImageApiKeyAuthorization();
    resume.resolve();
    await expect(saving).rejects.toBe(recoveryError);

    await expect(loadNodeImageApiKeyCredential()).rejects.toBe(recoveryError);
    await expect(clearNodeImageApiKey()).resolves.toBe(true);

    await expect(loadNodeImageApiKeyCredential()).resolves.toBeNull();
    expect(values.has(NODEIMAGE_API_KEY_STORAGE_KEY)).toBe(false);
  });

  it('repairs the stable baseline before a later authorization can save and roll back', async () => {
    values.set(NODEIMAGE_API_KEY_STORAGE_KEY, 'previous-key');
    const firstCandidateWritten = Promise.withResolvers<void>();
    const finishFirstCandidate = Promise.withResolvers<void>();
    const nextCandidateWritten = Promise.withResolvers<void>();
    const finishNextCandidate = Promise.withResolvers<void>();
    const recoveryError = new Error('restore failed');
    let writeCount = 0;
    vi.mocked(SecureStore.setItemAsync).mockImplementation(async (key, value) => {
      writeCount += 1;
      if (writeCount === 2) throw recoveryError;
      values.set(key, value);
      if (writeCount === 1) {
        firstCandidateWritten.resolve();
        await finishFirstCandidate.promise;
      } else if (value.includes('next-canceled-key')) {
        nextCandidateWritten.resolve();
        await finishNextCandidate.promise;
      }
    });
    const firstGeneration = beginNodeImageApiKeyAuthorization();
    const firstSaving = saveForAlice(firstGeneration, 'first-canceled-key');
    await firstCandidateWritten.promise;
    invalidateNodeImageApiKeyAuthorization();
    finishFirstCandidate.resolve();
    await expect(firstSaving).rejects.toBe(recoveryError);

    const nextGeneration = beginNodeImageApiKeyAuthorization();
    const nextSaving = saveForAlice(nextGeneration, 'next-canceled-key');
    await nextCandidateWritten.promise;
    invalidateNodeImageApiKeyAuthorization();
    finishNextCandidate.resolve();
    await expect(nextSaving).resolves.toBeUndefined();

    await expect(loadNodeImageApiKeyCredential()).resolves.toMatchObject({ apiKey: 'previous-key' });
    expect(values.get(NODEIMAGE_API_KEY_STORAGE_KEY)).toBe('previous-key');
  });

  it('restores the prior key when the NodeSeek epoch changes during persistence', async () => {
    const previousCredential = verifiedValue('previous-key', 'nodeseek:bob');
    values.set(NODEIMAGE_API_KEY_STORAGE_KEY, previousCredential);
    let authorizationCurrent = true;
    const { paused, resume } = pauseFirstWrite('before');

    const generation = beginNodeImageApiKeyAuthorization();
    const saving = saveForAlice(generation, 'stale-authorized-key', () => authorizationCurrent);
    await paused.promise;
    authorizationCurrent = false;
    resume.resolve();

    await expect(saving).resolves.toBeUndefined();
    expect(values.get(NODEIMAGE_API_KEY_STORAGE_KEY)).toBe(previousCredential);
  });

  it.each(priorCredentials())(
    'preserves a newer key written during a paused save instead of rolling back over it ($name)',
    async ({ priorValue }) => {
      if (priorValue) values.set(NODEIMAGE_API_KEY_STORAGE_KEY, priorValue);
      const newerCredential = verifiedValue('newer-authorized-key', 'nodeseek:alice');
      const { paused, resume } = pauseFirstWrite('after');
      let authorizationCurrent = true;
      const generation = beginNodeImageApiKeyAuthorization();
      const saving = saveForAlice(generation, 'stale-authorized-key', () => authorizationCurrent);
      await paused.promise;
      authorizationCurrent = false;
      values.set(NODEIMAGE_API_KEY_STORAGE_KEY, newerCredential);
      resume.resolve();

      await expect(saving).resolves.toBeUndefined();
      expect(values.get(NODEIMAGE_API_KEY_STORAGE_KEY)).toBe(newerCredential);
      expect(SecureStore.deleteItemAsync).not.toHaveBeenCalled();
      expect(SecureStore.setItemAsync).toHaveBeenCalledTimes(1);
    }
  );

  it.each(priorCredentials())(
    'rolls back the written key when the synchronous post-write commit callback rejects ($name)',
    async ({ priorValue }) => {
      if (priorValue) values.set(NODEIMAGE_API_KEY_STORAGE_KEY, priorValue);

      const generation = beginNodeImageApiKeyAuthorization();
      const onCommit = vi.fn(() => false);
      const saving = saveForAlice(generation, 'rejected-commit-key', () => true, onCommit);

      await expect(saving).resolves.toBeUndefined();
      expect(onCommit).toHaveBeenCalledWith('rejected-commit-key');
      expect(values.get(NODEIMAGE_API_KEY_STORAGE_KEY)).toBe(priorValue ?? undefined);
    }
  );

  it.each(['same authorization', 'new authorization'])(
    'retries an old read after a newer key is saved in the %s',
    async (authorization) => {
      values.set(NODEIMAGE_API_KEY_STORAGE_KEY, 'old-key');
      const firstReadStarted = Promise.withResolvers<void>();
      const allowFirstRead = Promise.withResolvers<void>();
      let readCount = 0;
      vi.mocked(SecureStore.getItemAsync).mockImplementation(async (key) => {
        readCount += 1;
        const value = values.get(key) || null;
        if (readCount === 1) {
          firstReadStarted.resolve();
          await allowFirstRead.promise;
        }
        return value;
      });

      const initialGeneration = beginNodeImageApiKeyAuthorization();
      const loading = loadNodeImageApiKeyCredential();
      await firstReadStarted.promise;
      const generation =
        authorization === 'new authorization' ? beginNodeImageApiKeyAuthorization() : initialGeneration;
      const saving = saveForAlice(generation, 'new-key');
      await saving;
      allowFirstRead.resolve();

      await expect(loading).resolves.toMatchObject({ apiKey: 'new-key' });
      expect(readCount).toBe(3);
    }
  );

  it('keeps a legacy plain-text key unverified until the user saves it again', async () => {
    vi.mocked(SecureStore.getItemAsync).mockResolvedValue('legacy-key');

    const credential = await loadNodeImageApiKeyCredential();

    expect(credential).toEqual({
      apiKey: 'legacy-key',
      ownership: { kind: 'unverified' },
      version: 1
    });
    expect(nodeImageApiKeyUseStatus(credential, 'nodeseek:alice')).toBe('confirmation-required');
  });

  it('binds an automatically authorized key to the confirmed NodeSeek identity', async () => {
    const generation = beginNodeImageApiKeyAuthorization();

    await saveForAlice(generation, 'owned-key');
    const credential = await loadNodeImageApiKeyCredential();

    expect(nodeImageApiKeyUseStatus(credential, 'nodeseek:alice')).toBe('usable');
    expect(nodeImageApiKeyUseStatus(credential, 'nodeseek:bob')).toBe('identity-mismatch');
  });

  it.each([
    ['nodeseek:alice', 'nodeseek:bob'],
    ['nodeseek:anonymous', 'nodeseek:anonymous'],
    ['nodeseek:alice', 'nodeseek:anonymous'],
    ['nodeseek:alice', undefined as unknown as string]
  ])('writes nothing for authorization owner %s and settled owner %s', async (authorizationOwner, settledOwner) => {
    const generation = beginNodeImageApiKeyAuthorization();

    await expect(
      saveNodeImageApiKeyForGeneration(generation, 'must-not-be-written', authorizationOwner, settledOwner)
    ).resolves.toBeUndefined();

    expect(SecureStore.setItemAsync).not.toHaveBeenCalled();
    expect(SecureStore.deleteItemAsync).not.toHaveBeenCalled();
  });
});
