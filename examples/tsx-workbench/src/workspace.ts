import { createContext, createMemo, createSignal, onCleanup, useContext } from 'solid-js';
import { createList } from '@solid-mini/solid-mini';

export interface Subtask { readonly id: string; readonly title: string; readonly children: readonly Subtask[] }
export interface Task { id: string; title: string; done: boolean; children: readonly Subtask[] }
export type Loader = () => Promise<string>;

export function createWorkspace(load: Loader) {
  const tasks = createList<Task, 'id'>([
    { id: 'a', title: '设计交付', done: false, children: [
      { id: 'a1', title: '界面', children: [{ id: 'a11', title: '检查交互', children: [] }] },
      { id: 'a2', title: '文案', children: [] },
    ] },
    { id: 'b', title: '接口联调', done: false, children: [] },
    { id: 'c', title: '发布说明', done: true, children: [] },
  ], { key: 'id' });
  const [draft, setDraft] = createSignal('');
  const [query, setQuery] = createSignal('');
  const [filter, setFilter] = createSignal<'all' | 'open' | 'done'>('all');
  const [visible, setVisible] = createSignal(true);
  const [reversed, setReversed] = createSignal(false);
  const [notice, setNotice] = createSignal('');
  const [status, setStatus] = createSignal<'idle' | 'loading' | 'ready' | 'error'>('idle');
  const [suggestion, setSuggestion] = createSignal('尚未加载建议');
  const completed = createMemo(() => tasks.rows().filter(task => task.done).length);
  const shown = createMemo(() => {
    const rows = tasks.rows().filter(task =>
      (filter() === 'all' || task.done === (filter() === 'done')) && task.title.includes(query().trim()));
    return reversed() ? rows.reverse() : rows;
  });
  let nextId = 0, request = 0, active = true;
  onCleanup(() => { active = false; request++; });
  const add = () => {
    const title = draft().trim();
    if (!title) { setNotice('请先填写任务名称'); return; }
    tasks.append({ id: `new${++nextId}`, title, done: false, children: [] });
    setDraft(''); setNotice('已添加任务');
  };
  const rename = (id: string, value: string) => {
    if (!value.trim()) { setNotice('任务名称不能为空'); return false; }
    tasks.update(id, { title: value.trim() }); setNotice('已保存名称'); return true;
  };
  const refresh = async () => {
    const token = ++request;
    setStatus('loading');
    try {
      const value = await load();
      // A superseded request or an unloaded page must not publish a result.
      if (!active || token !== request) return;
      setSuggestion(value); setStatus('ready');
    } catch {
      if (active && token === request) setStatus('error');
    }
  };
  return { tasks, draft, setDraft, query, setQuery, filter, setFilter, visible, setVisible,
    notice, status, suggestion, completed, shown, add, rename, refresh,
    toggle(id: string) { tasks.update(id, task => ({ done: !task.done })); },
    completeNext() { const task = tasks.rows().find(task => !task.done); if (task) tasks.update(task.id, { done: true }); },
    reverse() { setReversed(value => !value); },
    clear() { tasks.replace([]); },
  };
}

export type Workspace = ReturnType<typeof createWorkspace>;
export const WorkspaceContext = createContext<Workspace>();
export function useWorkspace() {
  const workspace = useContext(WorkspaceContext);
  if (!workspace) throw new Error('Workspace provider is required');
  return workspace;
}
