import { safeStorage } from "electron";

export const accountStorage =
  process.platform === "darwin"
    ? {
        // Keychain access may require user interaction. Keep it off the main thread.
        available: () => safeStorage.isAsyncEncryptionAvailable(),
        encrypt: (value: string) => safeStorage.encryptStringAsync(value),
        decrypt: async (value: Buffer) => (await safeStorage.decryptStringAsync(value)).result,
      }
    : {
        available: () =>
          safeStorage.isEncryptionAvailable() &&
          (process.platform !== "linux" ||
            safeStorage.getSelectedStorageBackend() !== "basic_text"),
        encrypt: (value: string) => safeStorage.encryptString(value),
        decrypt: (value: Buffer) => safeStorage.decryptString(value),
      };
