import { useLayoutEffect, useState, type CSSProperties } from 'react'
import type { Message } from '../../../../../shared/types'
import { playPendingEffect, type CompletionEffect } from '../../../store/completionEffect'
import './CompletionGlow.css'

export function MessageCompletionGlow({ message }: { message: Message }) {
  const [effect, setEffect] = useState<CompletionEffect>()
  useLayoutEffect(() => playPendingEffect(message, setEffect), [message])
  return effect ? <CompletionGlow effect={effect} onEnd={() => setEffect(undefined)} /> : null
}

const crest = 'M0 50 C160 4 300 92 480 48 S780 12 960 54 S1240 80 1440 38'

export function CompletionGlow({ effect, onEnd }: { effect: CompletionEffect; onEnd: () => void }) {
  const style = {
    '--glow-color': effect.color === 'accent' ? 'var(--accent)' : effect.color,
    '--glow-time': `${effect.duration}ms`,
    opacity: effect.intensity / 100,
    transform: effect.direction === 'down' && effect.style !== 'pulse' ? 'scaleY(-1)' : undefined,
  } as CSSProperties

  return (
    <div aria-hidden="true" style={style} className={`completion-glow completion-glow--${effect.style}`}>
      <div className="completion-glow__travel" onAnimationEnd={e => {
        if (e.target === e.currentTarget) onEnd()
      }}>
        {effect.style === 'wave' && (
          <svg className="completion-glow__band" viewBox="0 0 1440 120" preserveAspectRatio="none" fill="none" stroke="currentColor">
            <path d={crest} strokeWidth="52" opacity=".32" transform="translate(0 15)" style={{ filter: 'blur(15px)' }} />
            <path d={crest} strokeWidth="14" opacity=".56" style={{ filter: 'blur(6px)' }} />
            <path d={crest} strokeWidth="2" opacity=".85" />
          </svg>
        )}
        {(effect.style === 'aurora' || effect.style === 'shimmer') && <div className="completion-glow__band" />}
      </div>
    </div>
  )
}
