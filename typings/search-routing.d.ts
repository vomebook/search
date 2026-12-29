interface VoiceOfMLRouteState {
  mode: string; repo: string | null; browserRepo: string | null; browserPath: string; query: string; sort: string;
  filterRepos: string[]; filterExtensions: string[]; filterFolderSelfs: string[]; filterFolderSubtrees: string[];
  filterMinSize: number | null; filterMaxSize: number | null;
  searchFolders: boolean; exact: boolean; useLocalMode: boolean; recordHistory: boolean; useMirrorLinks: boolean;
  leftSidebarOpen: boolean; rightSidebarOpen: boolean; wide: boolean;
}
interface VoiceOfMLRouteOptions { includeQuery?: boolean; displaySizes?: boolean }
type VoiceOfMLRouteParams = Record<string, string | string[] | undefined> & { min_size?: string; max_size?: string };
interface VoiceOfMLRouteProjection {
  query: string; queryTruncated: boolean; filterRepos: string[]; filterExtensions: string[] | null;
  sort: string;
  searchFolders: boolean; exact: boolean; useLocalMode: boolean; recordHistory: boolean; useMirrorLinks: boolean;
  leftSidebarOpen: boolean; rightSidebarOpen: boolean; wide: boolean;
  browserRepo: string | null; browserPath: string;
}
interface VoiceOfMLRouterDependencies {
  readState(): VoiceOfMLRouteState;
  buildParams(options?: VoiceOfMLRouteOptions): URLSearchParams;
  readerOpen(): boolean;
  currentURL(): string;
  replaceURL(url: string): void;
  commitAppliedURL(url: string): void;
  persistSession(): void;
}
declare var VoiceOfMLRoute: {
  parse(hash: string): { mode: string; repo: string | null; params: VoiceOfMLRouteParams };
  buildParams(state: VoiceOfMLRouteState, formatSize: (value: number) => string | null, options?: VoiceOfMLRouteOptions): URLSearchParams;
  repoParamValue(repo: string): string;
  url(params: URLSearchParams): string;
  project(params: VoiceOfMLRouteParams, mode: string, initialized: boolean, isMobile?: boolean): VoiceOfMLRouteProjection;
};
declare var VoiceOfMLRouter: { create(deps: VoiceOfMLRouterDependencies): {
  sync(): void;
}};
