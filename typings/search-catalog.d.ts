interface CatalogSidebarFolderRaw { n?: string; c?: number }
interface CatalogSidebarFileRaw { n?: string; e?: string; t?: unknown; s?: string | number; p?: string; storage?: string; o?: number }
interface CatalogSidebarTreeNode {
  isRoot?: boolean; name: string; path: string; count: number;
  hasDirectFiles: boolean; hasChildren: boolean; showSelfToggle: boolean;
  children: CatalogSidebarTreeNode[];
}
interface CatalogSidebarDirectoryRecord {
  repo: string; path: string; generation: string;
  folders: CatalogSidebarFolderRaw[]; files: CatalogSidebarFileRaw[];
  entries: VoiceOfMLSidebarEntries; node: CatalogSidebarTreeNode | null;
}
interface CatalogSidebarPayload {
  repo?: string; path?: string; repos?: VoiceOfMLFilterCount[];
  folders?: {n?: string; c?: number}[];
  files?: {n?: string; e?: string; t?: unknown; s?: string | number; p?: string; storage?: string}[];
  tree?: VoiceOfMLFilterFolder[] | null;
}
interface PagesCatalogDependencies {
  apiBase: string; apiAvailable(): boolean;
  fetchJSON(url: string, timeout: number, requireOK?: boolean): Promise<unknown>;
  noteApiSuccess(): void; noteApiFailure(): void;
  localWorker(repo: string, path: string): Promise<VoiceOfMLSidebarEntries>;
}
declare var VoiceOfMLCatalogSidebarPayload: {
  normalize(data: unknown, path?: string): unknown;
  normalizeTree(data: unknown, fallbackPath?: string): CatalogSidebarTreeNode | null;
};
declare var VoiceOfMLCatalogClient: {create(deps: PagesCatalogDependencies): {
  fetchRepos(): Promise<VoiceOfMLFilterCount[] | null>;
  fetchExtensions(repo: string | null): Promise<VoiceOfMLFilterCount[] | null>;
  fetchFolderTree(repo: string | null, cacheKey?: string | null): Promise<VoiceOfMLFilterFolder[] | null>;
  fetchFolderContents(repo: string | null, path: string): Promise<VoiceOfMLSidebarEntries | null | undefined>;
  loadSidebarInitial(repo: string | null): Promise<VoiceOfMLSidebarEntries | null>;
  loadStaticDirectory(repo: string, path: string): Promise<CatalogSidebarDirectoryRecord | null>;
  loadStaticContents(repo: string, path: string): Promise<VoiceOfMLSidebarEntries | null>;
  loadStaticTree(repo: string, path: string): Promise<CatalogSidebarTreeNode | null>;
  browserContents(repo: string, path: string): VoiceOfMLSidebarEntries | null;
  prefetchStaticDirectory(repo: string, path: string): void;
  prefetchStaticChildren(repo: string, path: string, folders: unknown): void;
  prefetchStaticRepositoryRoots(repos: unknown): void;
  hasStaticDirectory(repo: string, path: string): boolean;
  sidebarDirectoryCache: BoundedResponseCache<CatalogSidebarDirectoryRecord>;
  sidebarDirectoryPending: Map<string, Promise<CatalogSidebarDirectoryRecord | null>>;
  getFolderContents(repo: string | null, path: string): Promise<VoiceOfMLSidebarEntries | undefined>;
  folderTreeCache: Map<string, VoiceOfMLFilterFolder[]>;
  folderContentsCache: BoundedResponseCache<VoiceOfMLSidebarEntries>;
  browserApiPending: Map<string, Promise<VoiceOfMLSidebarEntries | null>>;
  extensionApiCache: Map<string, VoiceOfMLFilterCount[]>;
  extensionApiPending: Map<string, Promise<VoiceOfMLFilterCount[] | null>>;
  repoApiCache: VoiceOfMLFilterCount[] | null;
  repoApiPending: Promise<VoiceOfMLFilterCount[] | null> | null;
}};
