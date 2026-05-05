import type { Task } from '../../db/schema.js'

const STATUS_COLOR: Record<Task['status'], string> = {
  pending: 'bg-zinc-700',
  running: 'bg-blue-600 animate-pulse',
  done: 'bg-emerald-600',
  needs_attention: 'bg-amber-600',
  failed: 'bg-red-600',
  cancelled: 'bg-zinc-500',
}

export function taskListPartial(tasks: Task[]): string {
  if (tasks.length === 0) return `<p class="text-zinc-400">No tasks yet. Create one above.</p>`
  return `<ul class="space-y-2">${tasks.map(t => `
    <li class="border border-zinc-800 rounded p-3 hover:bg-zinc-900 cursor-pointer"
        hx-get="/tasks/${t.id}" hx-target="#detail" hx-swap="innerHTML">
      <div class="flex items-center justify-between">
        <span class="font-medium">${escapeHtml(t.title)}</span>
        <span class="text-xs px-2 py-1 rounded ${STATUS_COLOR[t.status]}">${t.status}</span>
      </div>
      <div class="text-xs text-zinc-500 mt-1">${new Date(t.createdAt).toLocaleString()}</div>
    </li>`).join('')}</ul>`
}

export function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}
