import { readFile } from "node:fs/promises";
import { type Static, Type } from "typebox";
import { parseJson } from "./parse-json.ts";

const StorageItemSchema = Type.Object({
  name: Type.String(),
  value: Type.String(),
});

const StoredOriginSchema = Type.Object({
  origin: Type.String({ minLength: 1 }),
  localStorage: Type.Array(StorageItemSchema),
});

export type StoredOrigin = Static<typeof StoredOriginSchema>;

const StorageStateSchema = Type.Object({
  cookies: Type.Optional(Type.Array(StorageItemSchema)),
  origins: Type.Optional(Type.Array(StoredOriginSchema)),
});

type StorageState = Static<typeof StorageStateSchema>;

export async function readStorageState(path: string): Promise<StorageState> {
  return parseJson(StorageStateSchema, await readFile(path, "utf8"), path);
}
