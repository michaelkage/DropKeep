const configuredApiBase = import.meta.env.VITE_API_BASE_URL?.trim().replace(/\/+$/, '') || '';

export function apiUrl(path: string): string {
  const normalizedPath = path.startsWith('/') ? path : `/${path}`;
  return configuredApiBase ? `${configuredApiBase}${normalizedPath}` : normalizedPath;
}

export function isGitHubPagesWithoutApi(): boolean {
  return (
    typeof window !== 'undefined' &&
    (window.location.hostname.endsWith('.github.io') || import.meta.env.BASE_URL !== '/') &&
    !configuredApiBase
  );
}
