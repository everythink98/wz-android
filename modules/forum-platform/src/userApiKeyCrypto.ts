import { requireOptionalNativeModule } from 'expo';

export const USER_API_KEY_CRYPTO_MODULE_NAME = 'UserApiKeyCrypto';
export const LINUXDO_OTP_KEY_ALIAS_PREFIX = 'wz_linuxdo_otp_rsa_';

export interface UserApiKeyCryptoDecryptedCallback {
  payloadJson: string;
  otp: string;
}

export interface UserApiKeyCryptoNativeModule {
  generateKeyPair(keyAlias: string): Promise<string>;
  decryptCallback(keyAlias: string, payloadB64: string, otpB64: string): Promise<UserApiKeyCryptoDecryptedCallback>;
  deleteKeyAlias(keyAlias: string): Promise<void>;
  cleanupExpiredKeyAliases(maxAgeMs?: number): Promise<number>;
}

export function getUserApiKeyCryptoModule(): UserApiKeyCryptoNativeModule | null {
  return requireOptionalNativeModule<UserApiKeyCryptoNativeModule>(USER_API_KEY_CRYPTO_MODULE_NAME);
}
