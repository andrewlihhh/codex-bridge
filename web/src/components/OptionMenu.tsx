import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { Check, ChevronDown } from 'lucide-react'
import { useBridge } from '../store'

export interface OptionChoice {
  value: string
  label: string
  description?: string
  disabled?: boolean
}

type Placement = 'up' | 'down'

export function useFloatingPopover(
  open: boolean,
  anchor: RefObject<HTMLElement | null>,
  panel: RefObject<HTMLElement | null>,
  placement: Placement,
  preferredWidth: number,
  contentSize = 0,
): CSSProperties {
  const [position, setPosition] = useState<{ left: number; top: number; width: number; maxHeight: number } | null>(null)

  useLayoutEffect(() => {
    if (!open) {
      setPosition(null)
      return
    }

    function update() {
      const trigger = anchor.current
      const popover = panel.current
      if (!trigger || !popover) return
      const viewport = window.visualViewport
      const edgeLeft = viewport?.offsetLeft ?? 0
      const edgeTop = viewport?.offsetTop ?? 0
      const viewportWidth = viewport?.width ?? window.innerWidth
      const viewportHeight = viewport?.height ?? window.innerHeight
      const edgeRight = edgeLeft + viewportWidth
      const edgeBottom = edgeTop + viewportHeight
      const margin = 12
      const gap = 8
      const rect = trigger.getBoundingClientRect()
      const width = Math.min(preferredWidth, Math.max(0, viewportWidth - margin * 2))
      popover.style.width = `${width}px`
      const naturalHeight = Math.min(popover.scrollHeight + 2, Math.max(0, viewportHeight - margin * 2))
      const above = Math.max(0, rect.top - edgeTop - margin - gap)
      const below = Math.max(0, edgeBottom - rect.bottom - margin - gap)
      const flip = placement === 'up' ? above < Math.min(naturalHeight, 120) && below > above
        : below < Math.min(naturalHeight, 120) && above > below
      const side = flip ? (placement === 'up' ? 'down' : 'up') : placement
      const maxHeight = side === 'up' ? above : below
      const height = Math.min(naturalHeight, maxHeight)
      const left = Math.min(Math.max(rect.left, edgeLeft + margin), edgeRight - margin - width)
      const desiredTop = side === 'up' ? rect.top - gap - height : rect.bottom + gap
      const top = Math.min(Math.max(desiredTop, edgeTop + margin), edgeBottom - margin - height)
      setPosition(current => current?.left === left && current.top === top &&
        current.width === width && current.maxHeight === maxHeight ? current :
        { left, top, width, maxHeight })
    }

    update()
    const observer = new ResizeObserver(update)
    if (anchor.current) observer.observe(anchor.current)
    if (panel.current) observer.observe(panel.current)
    window.addEventListener('resize', update)
    document.addEventListener('scroll', update, true)
    window.visualViewport?.addEventListener('resize', update)
    window.visualViewport?.addEventListener('scroll', update)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', update)
      document.removeEventListener('scroll', update, true)
      window.visualViewport?.removeEventListener('resize', update)
      window.visualViewport?.removeEventListener('scroll', update)
    }
  }, [open, anchor, panel, placement, preferredWidth, contentSize])

  return { position: 'fixed', left: position?.left ?? 0, top: position?.top ?? 0,
    width: position?.width ?? preferredWidth, maxHeight: position?.maxHeight,
    visibility: position ? 'visible' : 'hidden' }
}

interface OptionMenuProps {
  label: string
  display: ReactNode
  value: string
  options: OptionChoice[]
  onChange: (value: string) => void
  title?: string
  defaultValue?: string
  placement?: Placement
  className?: string
}

export function OptionMenu({ label, display, value, options, onChange, title,
  defaultValue = '', placement = 'up', className = 'control' }: OptionMenuProps) {
  const id = useId()
  const open = useBridge(s => s.openOptionMenu === id)
  const trigger = useRef<HTMLButtonElement>(null)
  const panel = useRef<HTMLDivElement>(null)
  const itemRefs = useRef<(HTMLButtonElement | null)[]>([])
  const [activeIndex, setActiveIndex] = useState(0)
  const floating = useFloatingPopover(open, trigger, panel, placement, placement === 'up' ? 308 : 280, options.length)
  const selectedIndex = options.findIndex(option => option.value === value && !option.disabled)
  const selected = options.find(option => option.value === value)
  const enabled = options.map((option, index) => option.disabled ? -1 : index).filter(index => index >= 0)

  useEffect(() => () => {
    if (useBridge.getState().openOptionMenu === id) useBridge.setState({ openOptionMenu: null })
  }, [id])

  function openMenu(startIndex?: number) {
    const index = startIndex ?? (selectedIndex >= 0 ? selectedIndex : enabled[0])
    setActiveIndex(index ?? 0)
    useBridge.setState({ openOptionMenu: id, directoryOpen: false })
  }

  function closeMenu() {
    useBridge.setState({ openOptionMenu: null })
    trigger.current?.focus()
  }

  function choose(index: number) {
    const option = options[index]
    if (!option || option.disabled) return
    useBridge.setState({ openOptionMenu: null })
    onChange(option.value)
    trigger.current?.focus()
  }

  useLayoutEffect(() => {
    if (open) itemRefs.current[activeIndex]?.focus()
  }, [open, activeIndex])

  function move(key: string) {
    if (!enabled.length) return
    const current = enabled.indexOf(activeIndex)
    const next = key === 'Home' ? enabled[0] : key === 'End' ? enabled.at(-1)!
      : key === 'ArrowDown' ? enabled[(current + 1 + enabled.length) % enabled.length]
        : enabled[(current - 1 + enabled.length) % enabled.length]
    setActiveIndex(next)
  }

  return <div className={'option-menu-wrap' + (className === 'project-filter' ? ' sidebar-option' : '')} data-option-menu>
    <button ref={trigger} type="button" className={`${className} option-trigger`}
      data-option-menu-trigger aria-label={`${label}: ${selected?.label || label}`}
      aria-haspopup="listbox" aria-expanded={open} aria-controls={open ? id : undefined}
      data-active={open || value !== defaultValue} title={title || label}
      onClick={() => open ? closeMenu() : openMenu()}
      onKeyDown={event => {
        if (event.key === 'Escape' && open) {
          event.preventDefault(); event.stopPropagation(); closeMenu()
        } else if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
          event.preventDefault(); event.stopPropagation()
          if (!open) openMenu(event.key === 'End' || event.key === 'ArrowUp' ? enabled.at(-1) : enabled[0])
          else move(event.key)
        } else if ((event.key === 'Enter' || event.key === ' ') && !open) {
          event.preventDefault(); openMenu()
        }
      }}>
      {display}<ChevronDown size={13} className="option-chevron" />
    </button>
    {open && createPortal(<div ref={panel} id={id} className="option-popover" style={floating}
      data-option-menu role="listbox" aria-label={label}
      onKeyDown={event => {
        if (event.key === 'Escape') {
          event.preventDefault(); event.stopPropagation(); closeMenu()
        } else if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
          event.preventDefault(); event.stopPropagation(); move(event.key)
        } else if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault(); event.stopPropagation(); choose(activeIndex)
        } else if (event.key === 'Tab') {
          useBridge.setState({ openOptionMenu: null })
        }
      }}>
      {options.map((option, index) => <button key={option.value} ref={element => { itemRefs.current[index] = element }}
        id={`${id}-${index}`} type="button" className="option-item" role="option"
        aria-selected={option.value === value} aria-disabled={option.disabled || undefined}
        disabled={option.disabled} tabIndex={index === activeIndex ? 0 : -1}
        onFocus={() => setActiveIndex(index)} onClick={() => choose(index)}>
        <span className="option-copy"><span className="option-label">{option.label}</span>
          {option.description && <span className="option-description">{option.description}</span>}</span>
        {option.value === value && <Check size={15} strokeWidth={2.2} className="option-check" />}
      </button>)}
    </div>, document.body)}
  </div>
}
