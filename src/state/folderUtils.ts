export interface FolderNode {
  id: string;
  name: string;
  parentId: string | null;
  sortOrder: number;
  createdAt: string;
  updatedAt: string;
}

/**
 * Checks whether moving `folderId` under `targetParentId` would create a cycle
 * (i.e. moving a folder into itself or one of its own descendants).
 */
export function wouldCreateCycle(
  folders: Pick<FolderNode, 'id' | 'parentId'>[],
  folderId: string,
  targetParentId: string | null
): boolean {
  if (!targetParentId) return false;
  if (folderId === targetParentId) return true;

  const parentMap = new Map(folders.map((f) => [f.id, f.parentId]));
  let cursor: string | null = targetParentId;
  const visited = new Set<string>();
  while (cursor) {
    if (cursor === folderId) return true;
    if (visited.has(cursor)) return true;
    visited.add(cursor);
    cursor = parentMap.get(cursor) ?? null;
  }
  return false;
}

/**
 * Returns `rootId` and all descendant folder IDs recursively.
 */
export function collectSubtreeIds(
  folders: Pick<FolderNode, 'id' | 'parentId'>[],
  rootId: string
): string[] {
  const childrenMap = new Map<string | null, string[]>();
  for (const f of folders) {
    const list = childrenMap.get(f.parentId) || [];
    list.push(f.id);
    childrenMap.set(f.parentId, list);
  }
  const result: string[] = [];
  const stack: string[] = [rootId];
  const seen = new Set<string>();
  while (stack.length > 0) {
    const curr = stack.pop()!;
    if (seen.has(curr)) continue;
    seen.add(curr);
    result.push(curr);
    const kids = childrenMap.get(curr) || [];
    for (const k of kids) stack.push(k);
  }
  return result;
}

/**
 * Builds an ordered breadcrumb chain from root to `folderId`.
 */
export function getFolderBreadcrumbs(
  folders: FolderNode[],
  folderId: string | null
): FolderNode[] {
  if (!folderId) return [];
  const map = new Map(folders.map((f) => [f.id, f]));
  const chain: FolderNode[] = [];
  let cursor: string | null = folderId;
  const seen = new Set<string>();
  while (cursor && !seen.has(cursor)) {
    seen.add(cursor);
    const node = map.get(cursor);
    if (!node) break;
    chain.unshift(node);
    cursor = node.parentId;
  }
  return chain;
}

/**
 * Formats a hierarchical folder path like "Kopf / T1w" for select dropdowns.
 */
export function getFolderPathLabel(folders: FolderNode[], folderId: string | null): string {
  if (!folderId) return 'Stammverzeichnis (/)';
  const crumbs = getFolderBreadcrumbs(folders, folderId);
  return crumbs.map((c) => c.name).join(' / ') || 'Unbekannter Ordner';
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}
