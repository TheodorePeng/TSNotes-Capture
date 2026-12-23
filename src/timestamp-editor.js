import { isolateHistory } from '@codemirror/commands'
import { markdown } from '@codemirror/lang-markdown'
import { ensureSyntaxTree } from '@codemirror/language'
import { EditorView, ViewPlugin } from '@codemirror/view'
import { timestampChanges, trailingClock, preserveClipboardLinks } from './timestamp-conversion.js'

const parser = markdown().language.parser

function applyChanges(view, changes) {
  if (changes.length) view.dispatch({
    changes,
    annotations: isolateHistory.of('full'),
    userEvent: 'input.timestamp'
  })
}

function convert(view, range, video, plainOnly = false) {
  const tree = ensureSyntaxTree(view.state, range.to, 20)
  if (!tree) return
  applyChanges(view, timestampChanges(view.state.doc, tree, range, video, {plainOnly}).changes)
}

function confirmRebinding(count) {
  const dialog = document.createElement('dialog')
  const form = document.createElement('form')
  form.method = 'dialog'
  const message = document.createElement('p')
  message.id = 'rebind-message'
  message.textContent = `选区中有 ${count} 个来源不同或待确认的时间链接。是否按显示时间将其绑定到当前草稿的视频？`
  dialog.setAttribute('aria-labelledby', message.id)
  const cancel = document.createElement('button')
  cancel.textContent = '取消'
  cancel.autofocus = true
  const confirm = document.createElement('button')
  confirm.textContent = '转换'
  confirm.value = 'convert'
  form.append(message,cancel,confirm)
  dialog.append(form)
  document.body.append(dialog)
  return new Promise(resolve=>{
    dialog.addEventListener('close',()=>{
      dialog.remove()
      resolve(dialog.returnValue === 'convert')
    },{once:true})
    dialog.showModal()
  })
}

export async function convertSelection(view, video, editable) {
  const state = view.state
  const selected = state.selection.main
  const range = selected.empty ? {from:0,to:state.doc.length} : selected
  const tree = ensureSyntaxTree(state, range.to, 20) ?? parser.parse(state.doc.toString())
  const options = timestampChanges(state.doc, tree, range, video)
  const protectedCount = options.protectedLinks.length
  const rebind = !selected.empty && protectedCount > 0 &&
    await confirmRebinding(protectedCount)
  if (!editable() || state !== view.state) return
  if (!selected.empty && protectedCount && !rebind) return '已取消转换'
  const changes = rebind ? [...options.changes, ...options.protectedLinks].sort((a,b)=>a.from-b.from) : options.changes
  applyChanges(view, changes)
  return `已转换 ${changes.length} 个时间戳${!rebind && protectedCount ? `，保留 ${protectedCount} 个外部链接` : ''}`
}

export function pasteTimestampText(event, view, video) {
  const clipboard = event.clipboardData
  if (!clipboard || !Array.from(clipboard.types).includes('text/plain')) return false
  const plain = clipboard.getData('text/plain')
  const bypass = view.plugin(pasteShortcut)?.plain
  const pasted = bypass ? {text:plain,reliable:false} : preserveClipboardLinks(plain, clipboard.getData('text/html'))
  event.preventDefault()
  if (!pasted.text) return true
  const from = view.state.selection.main.from
  view.dispatch(view.state.replaceSelection(pasted.text), {
    userEvent:'input.paste', annotations:isolateHistory.of('full'), scrollIntoView:true
  })
  const to = view.state.selection.main.head
  if (pasted.reliable && to === from + view.state.toText(pasted.text).length) convert(view,{from,to},video)
  return true
}

const pasteShortcut = ViewPlugin.fromClass(class {
  plain = false
  reset
  destroy() { clearTimeout(this.reset) }
}, {eventObservers:{
  keydown(event) {
    this.plain = event.shiftKey && (event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'v'
    clearTimeout(this.reset)
    if (this.plain) this.reset = setTimeout(()=>{this.plain=false},500)
  },
  paste() {
    // Observers run before paste handlers, so clear after the current event.
    queueMicrotask(()=>{this.plain=false})
  }
}})

export function typedTimestamps(video, editable) {
  return [pasteShortcut, ViewPlugin.fromClass(class {
    pending = null
    alive = true
    destroy() { this.alive = false }
    update(update) {
      if (!update.docChanged && !update.selectionSet && !update.focusChanged) return
      const {view,state} = update
      if (update.transactions.some(tr=>tr.isUserEvent('undo') || tr.isUserEvent('redo') ||
        tr.isUserEvent('input.paste') || tr.isUserEvent('input.timestamp') || tr.isUserEvent('delete'))) {
        this.pending = null
        return
      }
      const pending = this.pending
      this.pending = null
      const cursor = state.selection.main.head
      const typing = update.transactions.some(tr=>tr.isUserEvent('input.type'))
      if (typing && state.selection.main.empty && cursor > 0) {
        const line = state.doc.lineAt(cursor)
        const text = state.doc.sliceString(Math.max(line.from,cursor-20),cursor)
        const match = trailingClock(text)
        if (match) {
          this.pending = {from:cursor-match.length,to:cursor}
          return
        }
      }
      if (!pending) return
      const range = {from:update.changes.mapPos(pending.from,1),to:update.changes.mapPos(pending.to,-1)}
      if (range.from >= range.to) return
      if (view.composing) {
        this.pending = range
        return
      }
      const next = state.doc.sliceString(range.to,range.to+1)
      if (next && !/[\s,.;!?，。；！？、）】]/u.test(next)) return
      queueMicrotask(()=>{
        if (this.alive && view.state === state && editable() && !view.composing) convert(view,range,video(),true)
      })
    }
  })]
}
