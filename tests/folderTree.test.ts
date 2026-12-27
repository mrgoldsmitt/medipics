import { describe, expect, it } from 'vitest';
import {
  collectSubtreeIds,
  getFolderBreadcrumbs,
  wouldCreateCycle,
  type FolderNode,
} from '../src/state/folderUtils';

const sampleFolders: FolderNode[] = [
  { id: 'root-a', name: 'MRT', parentId: null, sortOrder: 0, createdAt: '', updatedAt: '' },
  { id: 'child-a1', name: 'Kopf', parentId: 'root-a', sortOrder: 0, createdAt: '', updatedAt: '' },
  { id: 'grand-a1', name: 'T1w', parentId: 'child-a1', sortOrder: 0, createdAt: '', updatedAt: '' },
  { id: 'root-b', name: 'CT', parentId: null, sortOrder: 1, createdAt: '', updatedAt: '' },
];

describe('Folder Hierarchy Utilities', () => {
  it('prevents moving a folder into itself or descendants', () => {
    expect(wouldCreateCycle(sampleFolders, 'root-a', 'root-a')).toBe(true);
    expect(wouldCreateCycle(sampleFolders, 'root-a', 'child-a1')).toBe(true);
    expect(wouldCreateCycle(sampleFolders, 'root-a', 'grand-a1')).toBe(true);
    expect(wouldCreateCycle(sampleFolders, 'root-a', 'root-b')).toBe(false);
    expect(wouldCreateCycle(sampleFolders, 'grand-a1', null)).toBe(false);
  });

  it('collects subtree IDs recursively', () => {
    const ids = collectSubtreeIds(sampleFolders, 'root-a').sort();
    expect(ids).toEqual(['child-a1', 'grand-a1', 'root-a']);
  });

  it('builds breadcrumbs from root to active folder', () => {
    const crumbs = getFolderBreadcrumbs(sampleFolders, 'grand-a1').map((c) => c.name);
    expect(crumbs).toEqual(['MRT', 'Kopf', 'T1w']);
  });
});
