import { create } from 'zustand';

export type TasksTab = 'all' | 'suggested' | 'done';
/** What an Agent's Tasks tab shows: one list, or one task over it. */
export interface TasksView {
  tab: TasksTab;
  taskId: string | null;
}
const START: TasksView = { tab: 'all', taskId: null };

/** Each Agent's, kept while the page is open: another tab of the panel and back changes nothing, and the chat can open one task. */
const useViews = create<{ views: Readonly<Record<string, TasksView>> }>(() => ({ views: {} }));

export const useTasksView = (projectId: string, botId: string): TasksView => useViews((state) => state.views[`${projectId}:${botId}`]) ?? START;

export function showTasks(projectId: string, botId: string, next: Partial<TasksView>): void {
  const key = `${projectId}:${botId}`;
  useViews.setState((state) => ({ views: { ...state.views, [key]: { ...(state.views[key] ?? START), ...next } } }));
}
