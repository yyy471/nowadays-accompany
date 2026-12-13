type Driver = "sdk" | "cli";
export interface Manifest {
  id: string;
  displayName: string;
  driver: Driver;
  nativeResume: boolean;
  modelProtocols: string[];
  command?: string;
  npmPackage?: string;
  windowsBins?: string[];
  entry: "index.mjs";
}
export function installedExecutable(file: string): string | undefined;
export function readAdapterCatalog(root: string, includeBuiltins?: boolean): Array<
  { id: string; driver: Driver; manifest: Manifest; version: string | null } |
  { id: string; driver: Driver; reason: string }
>;
