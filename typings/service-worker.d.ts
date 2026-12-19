declare var VoiceOfMLReaderResources: {
  runtimePaths(base: string): string[];
  shellAssets(base: string): string[];
  readonly readerComponentFiles: readonly string[];
  readonly searchHostFiles: readonly string[];
  apiOrigin(): string;
  apiUrl(path: string): string;
};
