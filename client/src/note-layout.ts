import { noteHeight as height, noteLayout, wrapNote as wrap } from '../../shared/note-layout.ts'

export { noteLayout }
const context = typeof document === 'undefined' ? null : document.createElement('canvas').getContext('2d')
if (context) context.font = noteLayout([''], 300, 65).font
const measure = context ? (line: string) => context.measureText(line).width : undefined
export function wrapNote(text: string) {
  return wrap(text, measure)
}
export function noteHeight(text: string, w: number) {
  return height(text, w, measure)
}
