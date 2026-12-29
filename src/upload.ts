export interface Message {
  id: string;
  text: string;
  url: string | null;
}
export interface Contact {
  email: string;
  /** Agreed to product news as well as quota and security notices. */
  news: boolean;
}
/** What the free CDN tells the owner of a site. */
export interface ServiceStatus {
  usage: { bytes: number; maxBytes: number; writes: number; maxWrites: number };
  messages: Message[];
  contact: Contact | null;
}

export const isEmail = (value: string) => value.length <= 254 && /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>".]+$/.test(value);

/** What a request to the managed service signs. Shared by both ends. */
export interface UploadRequest {
  method: string;
  path: string;
  time: number;
  /** SHA-256 of the live manifest this change was based on, "none", or "". */
  expected: string;
  bodyHash: string;
}

// The first line keeps this apart from manifests, which use the same key.
export const signedText = ({ method, path, time, expected, bodyHash }: UploadRequest) =>
  ["webmasterjs-upload/1", method, path, time, expected, bodyHash].join("\n");
