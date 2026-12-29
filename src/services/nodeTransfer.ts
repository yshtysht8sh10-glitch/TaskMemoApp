import * as DocumentPicker from 'expo-document-picker';
import { File, Paths } from 'expo-file-system';
import * as Sharing from 'expo-sharing';

import type { Node } from '@/models/node';
import { parseTaskMemoBackup, serializeTaskMemoBackup, type TaskMemoBackupSettings } from '@/services/nodeBackup';
import type { PinnedNote } from '@/services/pinnedNoteStorage';
import type { LegacyPinnedNoteCandidate } from '@/sync/taskMemoApplicationStore';

export async function exportMigrationSourceToFile(raw: string) {
  if (!(await Sharing.isAvailableAsync())) throw new Error('この端末ではファイル共有を利用できません。');
  const file = new File(Paths.cache, `taskmemo-v1-migration-source-${Date.now()}.json`);
  file.create(); file.write(raw);
  await Sharing.shareAsync(file.uri, { mimeType: 'application/json', UTI: 'public.json', dialogTitle: 'V1移行原本を退避する' });
}

export async function exportNodesToFile(nodes: Node[], pinnedNote: PinnedNote, settings: TaskMemoBackupSettings, legacyPinnedNoteCandidates: LegacyPinnedNoteCandidate[] = [], version?: 3 | 4) {
  if (!(await Sharing.isAvailableAsync())) throw new Error('この端末ではファイル共有を利用できません。');
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const file = new File(Paths.cache, `taskmemo-backup-${stamp}.json`);
  file.create();
  file.write(serializeTaskMemoBackup(nodes, pinnedNote, settings, new Date(), legacyPinnedNoteCandidates, version));
  await Sharing.shareAsync(file.uri, { mimeType: 'application/json', UTI: 'public.json', dialogTitle: 'TaskMemoデータを書き出す' });
}

export async function pickAndParseNodeBackup() {
  const result = await DocumentPicker.getDocumentAsync({ type: 'application/json', copyToCacheDirectory: true, multiple: false });
  if (result.canceled) return null;
  const file = new File(result.assets[0].uri);
  return parseTaskMemoBackup(await file.text());
}
