import { EditorView } from '@codemirror/view'

export function mountNoteNavigation(view, button, openAtEnd) {
  const scroller = view.scrollDOM
  const events = new AbortController()
  const passive = {passive:true, signal:events.signal}
  let frame = 0
  let hideTimer
  let keepAtEnd = openAtEnd
  let corrections = 0
  let settleTimer

  function remaining() {
    return scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop
  }

  function showTemporarily() {
    button.classList.add('visible')
    clearTimeout(hideTimer)
    hideTimer = setTimeout(() => button.classList.remove('visible'), 2000)
  }

  function measure() {
    if (frame) return
    frame = requestAnimationFrame(() => {
      frame = 0
      if (!scroller.clientHeight) return
      if (keepAtEnd) {
        settleTimer ??= setTimeout(stopFollowing, 1800)
        if (remaining() > 2 && corrections++ < 6) scroller.scrollTop = scroller.scrollHeight
      }
      button.hidden = scroller.scrollHeight - scroller.clientHeight <= 2
      const toTop = remaining() <= 40
      const label = toTop ? '跳到笔记开头' : '跳到笔记末尾'
      button.dataset.direction = toTop ? 'up' : 'down'
      button.setAttribute('aria-label', label)
      button.title = label + (toTop ? '（Shift + 点击跳到末尾）' : '（Shift + 点击跳到开头）')
    })
  }

  function stopFollowing() {
    keepAtEnd = false
    clearTimeout(settleTimer)
    settleTimer = undefined
  }

  const resize = new ResizeObserver(measure)
  resize.observe(scroller)
  resize.observe(view.contentDOM)
  scroller.addEventListener('scroll', () => {
    showTemporarily()
    measure()
  }, passive)
  for (const type of ['wheel','touchstart','pointerdown']) {
    scroller.addEventListener(type, stopFollowing, passive)
  }
  view.dom.addEventListener('keydown', () => {
    stopFollowing()
    clearTimeout(hideTimer)
    button.classList.remove('visible')
  }, {capture:true, signal:events.signal})
  view.dom.addEventListener('compositionstart', stopFollowing, passive)

  button.onmousedown = event => event.preventDefault()
  button.onclick = event => {
    if (view.composing) return
    stopFollowing()
    const toTop = (remaining() <= 40) !== event.shiftKey
    if (toTop) {
      scroller.scrollTop = 0
    } else {
      keepAtEnd = true
      corrections = 0
      if (view.state.selection.main.empty) {
        const end = view.state.doc.length
        view.dispatch({selection:{anchor:end}, effects:EditorView.scrollIntoView(end,{y:'end'})})
        view.focus()
      }
      scroller.scrollTop = scroller.scrollHeight
    }
    showTemporarily()
    measure()
  }

  showTemporarily()
  measure()
  return () => {
    stopFollowing()
    events.abort()
    resize.disconnect()
    cancelAnimationFrame(frame)
    clearTimeout(hideTimer)
    button.onclick = button.onmousedown = null
    button.hidden = true
    button.classList.remove('visible')
  }
}
