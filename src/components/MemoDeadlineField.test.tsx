// @vitest-environment jsdom
import React, { act, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import type { DuePreset } from '../models/node';
import { MemoDeadlineField } from './MemoDeadlineField';
import { memoDeadlineDraft } from '../utils/memoDeadline';
import { allDeadlineGroupIds } from '../domain/deadlineView';
vi.mock('react-native', () => ({
  View: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  Text: ({ children }: { children: React.ReactNode }) => <span>{children}</span>,
  Pressable: ({ children, onPress, accessibilityState }: { children: React.ReactNode; onPress: () => void; accessibilityState?: { selected?: boolean } }) => <button aria-pressed={accessibilityState?.selected} onClick={onPress}>{children}</button>,
}));
vi.mock('../theme/theme', () => ({ useAppTheme: () => ({ colors: {} }) }));
const styles = { chips: {}, chip: {}, chipOn: {}, chipText: {}, chipTextOn: {} };

it('highlights the actual tomorrow value on reopen and direct date edits without emitting changes', async () => {
  vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date(2026, 10, 18, 8));
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const host = document.createElement('div'), root = createRoot(host), change = vi.fn();
  const render = async (custom: string) => act(async () => root.render(<MemoDeadlineField preset="custom" custom={custom} styles={styles} onChange={change} visibleGroupIds={new Set(allDeadlineGroupIds())} granularity="today" />));
  try {
    await render('2026/11/19 23:59');
    expect([...host.querySelectorAll('[aria-pressed="true"]')].map(b => b.textContent)).toEqual(['明日（11/19）']);
    await render('2026/11/19 15:00');
    expect([...host.querySelectorAll('[aria-pressed="true"]')].map(b => b.textContent)).toEqual(['日時指定']);
    expect(change).not.toHaveBeenCalled();
  } finally { await act(async () => root.unmount()); vi.useRealTimers(); }
});

it.each([null, new Date(2026, 10, 19, 23, 59, 43, 100)])('preserves an untouched legacy deadline %s and allows an explicit same-minute preset', async dueAt => {
  vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date(2026, 10, 18, 8));
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const original = { duePreset: 'custom' as const, dueAt };
  const host = document.createElement('div'), root = createRoot(host), save = vi.fn();
  function EditorHarness() {
    const [custom, setCustom] = useState('2026/11/19 23:59');
    const [edited, setEdited] = useState(false);
    return <><MemoDeadlineField preset="custom" custom={custom} original={original} edited={edited}
      styles={styles} visibleGroupIds={new Set(allDeadlineGroupIds())} granularity="today"
      onChange={(_, value) => { if (value !== undefined) { setCustom(value); setEdited(true); } }} />
      <button onClick={() => save(memoDeadlineDraft('custom', custom, undefined, new Date(), original, edited))}>保存</button></>;
  }
  const click = async (label: string) => act(async () => { [...host.querySelectorAll('button')].find(b => b.textContent?.startsWith(label))!.click(); });
  try {
    await act(async () => root.render(<EditorHarness />));
    await click('保存');
    expect(save).toHaveBeenLastCalledWith({ duePreset: 'custom', dueAt });
    await click('明日');
    expect([...host.querySelectorAll('[aria-pressed="true"]')].map(b => b.textContent)).toEqual(['明日（11/19）']);
    await click('保存');
    expect(save).toHaveBeenLastCalledWith({ duePreset: 'custom', dueAt: new Date(2026, 10, 19, 23, 59) });
  } finally { await act(async () => root.unmount()); vi.useRealTimers(); }
});

it('uses the current display settings instead of showing disabled presets', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const change = vi.fn(), host = document.createElement('div'); document.body.append(host); const root = createRoot(host);
  const config = { visibleGroupIds: new Set(['nextWeek' as const]), granularity: 'today' as const };
  try {
    await act(async () => root.render(<MemoDeadlineField preset="custom" custom="2030/08/14 15:12" styles={styles} onChange={change} {...config} />));
    expect([...host.querySelectorAll('button')].map(b => b.textContent)).not.toContain('来月');
    await act(async () => root.render(<MemoDeadlineField preset="custom" custom="2030/08/14 15:12" styles={styles} onChange={change} {...config} visibleGroupIds={new Set()} />));
    expect([...host.querySelectorAll('button')].map(b => b.textContent)).toEqual(['日時指定']);
    expect((host.querySelector('input[type="date"]') as HTMLInputElement).value).toBe('2030-08-14');
    await act(async () => root.render(<MemoDeadlineField preset="custom" custom="2030/08/14 15:12" styles={styles} onChange={change} {...config} visibleGroupIds={new Set(['nextMonth'])} />));
    expect([...host.querySelectorAll('button')].some(b => b.textContent?.startsWith('来月'))).toBe(true);
    expect([...host.querySelectorAll('button')].some(b => b.textContent?.startsWith('来週'))).toBe(false);
    expect(change).not.toHaveBeenCalled();
  } finally { await act(async () => root.unmount()); host.remove(); }
});

it.each([
  [13, ''],
  [17, '・今週'],
  [31, '・今週・今月'],
] as const)('changes today granularity on October %i with suffix "%s" without rewriting a legacy hidden deadline', async (day, mergedSuffix) => {
  // Labels intentionally merge on calendar boundaries; never depend on the runner's date.
  vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date(2026, 9, day, 8));
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const change = vi.fn(), host = document.createElement('div'); document.body.append(host); const root = createRoot(host);
  const visibleGroupIds = new Set(allDeadlineGroupIds());
  try {
    await act(async () => root.render(<MemoDeadlineField preset="afternoon" custom="2026/10/01 17:00" styles={styles} onChange={change} visibleGroupIds={visibleGroupIds} granularity="amPm" />));
    let labels = [...host.querySelectorAll('button')].map(b => b.textContent);
    expect(labels).toContain('今日-午前（～12:00）'); expect(labels).toContain(`今日-午後${mergedSuffix}（～24:00）`);
    expect(labels).not.toContain('午後まで'); expect(labels).not.toContain('今日中');
    await act(async () => root.render(<MemoDeadlineField preset="afternoon" custom="2026/10/01 17:00" styles={styles} onChange={change} visibleGroupIds={visibleGroupIds} granularity="threePart" />));
    labels = [...host.querySelectorAll('button')].map(b => b.textContent);
    expect(labels).toContain('今日-朝（～10:00）'); expect(labels).toContain('今日-昼（～17:00）'); expect(labels).toContain(`今日-夜${mergedSuffix}（～24:00）`);
    expect(labels).not.toContain('今日-午前（～12:00）');
    expect((host.querySelector('input[type="date"]') as HTMLInputElement).value).toBe('2026-10-01');
    expect((host.querySelector('input[type="time"]') as HTMLInputElement).value).toBe('17:00');
    expect(change).not.toHaveBeenCalled();
  } finally { await act(async () => root.unmount()); host.remove(); vi.useRealTimers(); }
});

it('always allows entering and saving a date in an OFF group, including when none is OFF', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const host = document.createElement('div'); document.body.append(host); const root = createRoot(host), save = vi.fn();
  function EditorHarness() {
    const [preset, setPreset] = useState<DuePreset>('none'), [custom, setCustom] = useState('2030/08/14 15:12');
    return <><MemoDeadlineField preset={preset} custom={custom} styles={styles} visibleGroupIds={new Set()} granularity="today" onChange={(p, value) => {
      setPreset(p); if (value !== undefined) setCustom(value);
    }} /><button onClick={() => save(memoDeadlineDraft(preset, custom))}>保存</button></>;
  }
  try {
    await act(async () => root.render(<EditorHarness />));
    expect([...host.querySelectorAll('button')].map(b => b.textContent)).toEqual(['日時指定','保存']);
    await act(async () => { [...host.querySelectorAll('button')].find(b => b.textContent === '日時指定')!.click(); });
    const input = host.querySelector('input[type="date"]') as HTMLInputElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, '2035-06-01');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => { [...host.querySelectorAll('button')].find(b => b.textContent === '保存')!.click(); });
    expect(save).toHaveBeenCalledWith({ duePreset: 'custom', dueAt: new Date(2035,5,1,15,12) });
  } finally { await act(async () => root.unmount()); host.remove(); }
});

it.each([
  ['来週', '2028-02-12'], ['来月', '2028-02-29'], ['来年', '2029-12-31'],
] as const)('the actual Memo field selects %s without emitting changes merely on open', async (label, expected) => {
  vi.useFakeTimers(); vi.setSystemTime(new Date(2028, 0, 31, 8));
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const change = vi.fn(), save = vi.fn();
  function EditorHarness() {
    const [preset, setPreset] = useState<DuePreset>('custom'), [custom, setCustom] = useState('2030/08/14 15:12');
    return <><MemoDeadlineField preset={preset} custom={custom} styles={styles} visibleGroupIds={new Set(allDeadlineGroupIds())} granularity="today" onChange={(p, value) => {
      change(p, value); setPreset(p); if (value !== undefined) setCustom(value);
    }} /><button onClick={() => save(memoDeadlineDraft(preset, custom))}>保存</button></>;
  }
  const host = document.createElement('div'); document.body.append(host); const root = createRoot(host);
  try {
    await act(async () => root.render(<EditorHarness />));
    expect(change).not.toHaveBeenCalled(); expect(save).not.toHaveBeenCalled();
    expect((host.querySelector('input[type="date"]') as HTMLInputElement).value).toBe('2030-08-14');
    await act(async () => { [...host.querySelectorAll('button')].find(b => b.textContent?.startsWith(label))!.click(); });
    const pressed = [...host.querySelectorAll('[aria-pressed="true"]')];
    expect(pressed).toHaveLength(1);
    expect(pressed[0].textContent).toMatch(new RegExp(`^${label}`));
    expect((host.querySelector('input[type="date"]') as HTMLInputElement).value).toBe(expected);
    expect((host.querySelector('input[type="time"]') as HTMLInputElement).value).toBe('23:59');
    // Saving after midnight must keep the selected concrete date.
    vi.setSystemTime(new Date(2028, 1, 1, 8));
    await act(async () => { [...host.querySelectorAll('button')].find(b => b.textContent === '保存')!.click(); });
    const [year, month, day] = expected.split('-').map(Number);
    expect(save).toHaveBeenCalledWith({ duePreset: 'custom', dueAt: new Date(year, month - 1, day, 23, 59) });
  } finally { await act(async () => root.unmount()); host.remove(); vi.useRealTimers(); }
});
