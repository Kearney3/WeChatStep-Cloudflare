const encoder = new TextEncoder();

export async function credentialKey(secret: string): Promise<CryptoKey> {
  const bytes = Uint8Array.fromBase64(secret.trim());
  if (bytes.length !== 32) throw new Error("CREDENTIAL_KEY must contain 32 bytes in base64");
  return crypto.subtle.importKey("raw", bytes, "AES-GCM", false, ["encrypt", "decrypt"]);
}

export async function encryptPassword(key: CryptoKey, user: string, pwd: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const algorithm = { name: "AES-GCM", iv, additionalData: encoder.encode(user) };
  const ciphertext = await crypto.subtle.encrypt(algorithm, key, encoder.encode(pwd));
  return `v1.${iv.toBase64()}.${new Uint8Array(ciphertext).toBase64()}`;
}

export async function decryptPassword(key: CryptoKey, user: string, credential: string): Promise<string> {
  const [version, iv, ciphertext] = credential.split(".");
  if (version !== "v1" || !iv || !ciphertext) throw new Error("Invalid stored credential");
  const algorithm = { name: "AES-GCM", iv: Uint8Array.fromBase64(iv), additionalData: encoder.encode(user) };
  const plain = await crypto.subtle.decrypt(algorithm, key, Uint8Array.fromBase64(ciphertext));
  return new TextDecoder().decode(plain);
}
