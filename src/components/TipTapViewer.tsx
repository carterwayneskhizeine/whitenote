"use client"

import { useEffect, useRef } from 'react'
import { useEditor, EditorContent } from '@tiptap/react'
import StarterKit from '@tiptap/starter-kit'
import { Markdown } from '@tiptap/markdown'
import { Table } from '@tiptap/extension-table'
import { TableRow } from '@tiptap/extension-table-row'
import { TableCell } from '@tiptap/extension-table-cell'
import { TableHeader } from '@tiptap/extension-table-header'
import { CodeBlockLowlight } from '@tiptap/extension-code-block-lowlight'
import { Image } from '@tiptap/extension-image'
import { common, createLowlight } from 'lowlight'
import { createPlainMarked } from '@/lib/plain-marked'
import { mountMermaidViewer } from '@/lib/mermaid-viewer'
import { cn } from "@/lib/utils"

interface TipTapViewerProps {
  content: string
  className?: string
  onImageClick?: (index: number, url: string) => void
  maxLines?: number
  isExpanded?: boolean
  onOverflow?: (hasOverflow: boolean) => void
}

/**
 * Read-only TipTap viewer that supports Markdown content rendering.
 * Use this to display message content with proper Markdown formatting.
 */
export function TipTapViewer({ 
  content, 
  className, 
  onImageClick,
  maxLines,
  isExpanded = true,
  onOverflow
}: TipTapViewerProps) {
  const containerRef = useRef<HTMLDivElement>(null)
  // Create lowlight instance for syntax highlighting
  const lowlight = createLowlight(common)
  // marked instance without GFM bare-URL autolinking (preserve original input)
  const plainMarked = createPlainMarked()

  // Extract all image URLs from markdown content
  // 使用 Set 去重，确保相同的 URL 只出现一次
  const imageUrls = Array.from(new Set(
    content.match(/!\[.*?\]\(([^)]+)\)/g)?.map(match => {
      const url = match.match(/!\[.*?\]\(([^)]+)\)/)?.[1]
      return url || ''
    }).filter(url => url && !url.startsWith('data:')) || []
  ))

  const editor = useEditor({
    extensions: [
      StarterKit.configure({
        heading: {
          levels: [1, 2, 3, 4, 5, 6],
        },
        codeBlock: false, // Disable default code block, use CodeBlockLowlight instead
      }),
      Image.configure({
        inline: false,
        allowBase64: true,
        HTMLAttributes: {
          class: 'rounded-lg max-w-full h-auto cursor-pointer',
        },
      }),
      Table.configure({
        resizable: true,
      }),
      TableRow,
      TableHeader,
      TableCell,
      CodeBlockLowlight.configure({
        lowlight,
      }),
      Markdown.configure({
        marked: plainMarked,
        markedOptions: {
          gfm: true, // GitHub Flavored Markdown
          breaks: false, // Only \n\n creates new paragraph
        },
      }),
    ],
    content,
    contentType: 'markdown', // Parse content as Markdown
    immediatelyRender: false,
    editable: false, // Make it read-only
    editorProps: {
      attributes: {
        class: 'prose prose-sm dark:prose-invert max-w-none',
      },
    },
  })

  // Handle overflow detection using hidden measurement method
  useEffect(() => {
    if (!maxLines || !onOverflow || isExpanded) return

    // Wait for containerRef to be ready
    const container = containerRef.current
    if (!container) return

    const measureFullHeight = () => {
      const el = containerRef.current
      if (!el) return 0

      // Get the ProseMirror DOM element
      const proseMirror = el.querySelector('.ProseMirror')
      if (!proseMirror) return 0

      // Create a temporary hidden container for measurement
      const measureContainer = document.createElement('div')
      measureContainer.style.position = 'fixed'
      measureContainer.style.left = '-9999px'
      measureContainer.style.top = '-9999px'
      measureContainer.style.visibility = 'hidden'
      measureContainer.style.display = 'block'
      measureContainer.style.zIndex = '-9999'

      // Clone the ProseMirror content without CSS restrictions
      const clonedContent = proseMirror.cloneNode(true) as HTMLElement
      clonedContent.style.maxHeight = 'none'
      clonedContent.style.overflow = 'visible'

      measureContainer.appendChild(clonedContent)
      document.body.appendChild(measureContainer)

      // Measure the full height
      const fullHeight = clonedContent.scrollHeight

      // Clean up
      document.body.removeChild(measureContainer)

      return fullHeight
    }

    const checkOverflow = () => {
      const fullHeight = measureFullHeight()

      // Estimate max-height: 20em at 16px base = 320px (roughly 9-10 lines)
      const estimatedMaxHeight = 320
      const hasOverflow = fullHeight > estimatedMaxHeight

      onOverflow(hasOverflow)
    }

    // Check after a short delay to allow TipTap to render
    const timer = setTimeout(checkOverflow, 100)
    const timer2 = setTimeout(checkOverflow, 300)

    // Also use ResizeObserver to catch layout changes
    const resizeObserver = new ResizeObserver(checkOverflow)
    resizeObserver.observe(container)

    return () => {
      clearTimeout(timer)
      clearTimeout(timer2)
      resizeObserver.disconnect()
    }
  }, [maxLines, onOverflow, isExpanded, content, editor])

  // Replace ```mermaid code blocks with zoomable/fullscreen diagram viewers
  useEffect(() => {
    if (!editor) return

    let cancelled = false
    const cleanups: Array<() => void> = []

    const mountAll = () => {
      const blocks = editor.view.dom.querySelectorAll('pre')
      blocks.forEach((pre) => {
        if (pre.dataset.mermaidMounted) return
        const code = pre.querySelector('code')
        if (!code) return
        const lang =
          code.getAttribute('data-language') ||
          /language-([\w-]+)/.exec(code.className)?.[1] ||
          ''
        if (lang.toLowerCase() !== 'mermaid') return

        pre.dataset.mermaidMounted = 'true'
        const source = code.textContent || ''
        pre.innerHTML = ''
        mountMermaidViewer(pre, source, {
          dark: document.documentElement.classList.contains('dark'),
        })
          .then((cleanup) => {
            if (cancelled) cleanup()
            else cleanups.push(cleanup)
          })
          .catch(() => {
            // viewer 内部已展示错误信息
          })
      })
    }

    // Delay to ensure editor is fully rendered
    const timer = setTimeout(mountAll, 150)

    // Watch for content changes
    const observer = new MutationObserver(() => mountAll())
    observer.observe(editor.view.dom, {
      childList: true,
      subtree: true,
    })

    return () => {
      cancelled = true
      clearTimeout(timer)
      observer.disconnect()
      cleanups.forEach((cleanup) => cleanup())
    }
  }, [editor])

  // Add copy buttons to code blocks after editor is ready
  useEffect(() => {
    if (!editor) return

    const addCopyButtons = () => {
      const codeBlocks = editor.view.dom.querySelectorAll('pre')
      codeBlocks.forEach((pre: Element) => {
        // Skip if already has copy button
        if (pre.querySelector('.code-copy-btn')) return

        const button = document.createElement('button')
        button.className = 'code-copy-btn'
        button.innerHTML = '<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path></svg>'
        button.setAttribute('aria-label', 'Copy code')
        button.setAttribute('type', 'button')

        const handleClick = async (e: MouseEvent) => {
          e.preventDefault()
          e.stopPropagation()
          const code = pre.querySelector('code')
          if (code) {
            const text = code.textContent || ''
            try {
              await navigator.clipboard.writeText(text)
              button.classList.add('copied')
              setTimeout(() => {
                button.classList.remove('copied')
              }, 1000)
            } catch (error) {
              console.error('Failed to copy code:', error)
            }
          }
        }

        button.addEventListener('click', handleClick)
        pre.appendChild(button)
      })
    }

    // Delay to ensure editor is fully rendered
    const timer = setTimeout(() => {
      addCopyButtons()
    }, 100)

    // Watch for content changes
    const observer = new MutationObserver(() => {
      addCopyButtons()
    })

    const editorElement = editor.view.dom
    observer.observe(editorElement, {
      childList: true,
      subtree: true,
    })

    return () => {
      clearTimeout(timer)
      observer.disconnect()
    }
  }, [editor])

  // Add click handlers to images for lightbox
  useEffect(() => {
    if (!editor || !onImageClick) return

    const addImageClickHandlers = () => {
      const images = editor.view.dom.querySelectorAll('img')
      let markdownIndex = 0

      images.forEach((img: Element) => {
        const imageElement = img as HTMLImageElement
        const src = imageElement.src

        // 只处理 markdown 图片（在 imageUrls 列表中的图片）
        const isMarkdownImage = imageUrls.some(url => src.includes(url))

        if (isMarkdownImage && !imageElement.dataset.lightboxHandled) {
          // Capture current index for this handler
          const currentIndex = markdownIndex

          imageElement.dataset.lightboxHandled = 'true'
          imageElement.dataset.lightboxIndex = currentIndex.toString()

          const handleClick = (e: MouseEvent) => {
            e.preventDefault()
            e.stopPropagation()
            onImageClick(currentIndex, src)
          }

          imageElement.addEventListener('click', handleClick)
          markdownIndex++
        }
      })
    }

    // Delay to ensure editor is fully rendered
    const timer = setTimeout(() => {
      addImageClickHandlers()
    }, 150)

    // Watch for content changes
    const observer = new MutationObserver(() => {
      addImageClickHandlers()
    })

    const editorElement = editor.view.dom
    observer.observe(editorElement, {
      childList: true,
      subtree: true,
    })

    return () => {
      clearTimeout(timer)
      observer.disconnect()
    }
  }, [editor, onImageClick])

  if (!editor) {
    return null
  }

  return (
    <div 
      ref={containerRef}
      className={cn(
        "tipTap-viewer max-w-full",
        isExpanded ? "is-expanded" : "is-collapsed",
        className
      )}
      style={!isExpanded && maxLines ? {
        maxHeight: '20em',
        overflow: 'hidden',
      } : {}}
    >
      <EditorContent editor={editor} />
      <style jsx global>{`
        .tipTap-viewer .ProseMirror {
          outline: none;
          max-width: 100%;
          overflow-wrap: break-word;
          word-break: break-word;
          /* Follow the container's font size/line-height (X-style: timeline 15/20, detail 17/24)
             instead of prose-sm's fixed 14px/1.71 */
          font-size: inherit;
          line-height: inherit;
        }

        /* No trailing margin on the last block, keeps gap to media/action row clean */
        .tipTap-viewer .ProseMirror > :last-child {
          margin-bottom: 0;
        }

        .tipTap-viewer.is-collapsed .ProseMirror {
          max-height: 20em;
          overflow: hidden;
        }

        .tipTap-viewer.is-expanded .ProseMirror {
          max-height: none;
        }

        /* Headings */
        .tipTap-viewer .ProseMirror h1 {
          font-size: 1.5rem;
          font-weight: 700;
          margin-top: 1rem;
          margin-bottom: 0.5rem;
          line-height: 1.2;
        }

        .tipTap-viewer .ProseMirror h2 {
          font-size: 1.25rem;
          font-weight: 600;
          margin-top: 0.875rem;
          margin-bottom: 0.5rem;
          line-height: 1.3;
        }

        .tipTap-viewer .ProseMirror h3 {
          font-size: 1.125rem;
          font-weight: 600;
          margin-top: 0.75rem;
          margin-bottom: 0.5rem;
          line-height: 1.4;
        }

        .tipTap-viewer .ProseMirror h4,
        .tipTap-viewer .ProseMirror h5,
        .tipTap-viewer .ProseMirror h6 {
          font-size: 1rem;
          font-weight: 600;
          margin-top: 0.5rem;
          margin-bottom: 0.5rem;
        }

        /* Paragraphs: X-style breathing room between blocks (~one blank line) */
        .tipTap-viewer .ProseMirror p {
          margin-top: 0;
          margin-bottom: 1.25em;
          line-height: inherit;
        }

        /* Code blocks */
        .tipTap-viewer .ProseMirror pre {
          background-color: #1e1e1e;
          border-radius: 0.5rem;
          padding: 0.875rem 1rem;
          margin-top: 0.75rem;
          margin-bottom: 0.75rem;
          overflow-x: visible;
          overflow-y: hidden;
          border: 1px solid #333333;
          position: relative;
          pointer-events: auto;
          white-space: pre;
        }

        .tipTap-viewer .ProseMirror pre code {
          display: block;
          overflow-x: auto;
          white-space: pre;
          background-color: transparent;
          padding: 0;
          font-size: 1.0em;
          color: inherit;
          font-family: 'JetBrainsMono', 'Fira Code', Consolas, Monaco, monospace;
        }

        .tipTap-viewer .ProseMirror pre code::-webkit-scrollbar {
          height: 8px;
        }

        .tipTap-viewer .ProseMirror pre code::-webkit-scrollbar-track {
          background: #2d2d2d;
          border-radius: 4px;
        }

        .tipTap-viewer .ProseMirror pre code::-webkit-scrollbar-thumb {
          background: #555555;
          border-radius: 4px;
        }

        .tipTap-viewer .ProseMirror pre code::-webkit-scrollbar-thumb:hover {
          background: #666666;
        }

        .tipTap-viewer .ProseMirror pre::-webkit-scrollbar {
          height: 8px;
        }

        .tipTap-viewer .ProseMirror pre::-webkit-scrollbar-track {
          background: #2d2d2d;
          border-radius: 4px;
        }

        .tipTap-viewer .ProseMirror pre::-webkit-scrollbar-thumb {
          background: #555555;
          border-radius: 4px;
        }

        .tipTap-viewer .ProseMirror pre::-webkit-scrollbar-thumb:hover {
          background: #666666;
        }

        .tipTap-viewer .ProseMirror code {
          background-color: hsl(var(--muted) / 0.5);
          padding: 0.125rem 0.375rem;
          border-radius: 0.25rem;
          font-size: 0.875em;
          font-family: 'JetBrainsMono', 'Fira Code', Consolas, Monaco, monospace;
        }

        /* Code block copy button */
        .tipTap-viewer .ProseMirror pre .code-copy-btn {
          position: absolute;
          top: 0.5rem;
          right: 0.5rem;
          background-color: transparent;
          border: none;
          border-radius: 0.375rem;
          padding: 0.375rem;
          cursor: pointer;
          opacity: 0;
          transition: opacity 0.2s, color 0.2s;
          pointer-events: auto;
          display: flex;
          align-items: center;
          justify-content: center;
          z-index: 10;
        }

        /* Light mode (default) - white button */
        .tipTap-viewer .ProseMirror pre .code-copy-btn,
        :not(.dark) .tipTap-viewer .ProseMirror pre .code-copy-btn {
          color: #ffffff;
        }

        /* Dark mode - white button */
        .dark .tipTap-viewer .ProseMirror pre .code-copy-btn {
          color: #ffffff;
        }

        .tipTap-viewer .ProseMirror pre:hover .code-copy-btn {
          opacity: 1;
        }

        .tipTap-viewer .ProseMirror pre .code-copy-btn.copied {
          color: #22c55e !important;
          opacity: 1 !important;
        }

        /* Tables */
        .tipTap-viewer .ProseMirror table {
          border-collapse: collapse;
          table-layout: fixed;
          width: 100%;
          margin: 1rem 0;
          overflow: hidden;
          border-radius: 0.5rem;
          border: 1px solid hsl(var(--border));
        }

        .tipTap-viewer .ProseMirror table td,
        .tipTap-viewer .ProseMirror table th {
          min-width: 1em;
          border: 1px solid hsl(var(--border));
          padding: 0.5rem 0.75rem;
          vertical-align: top;
          box-sizing: border-box;
          position: relative;
          background-color: hsl(var(--background));
        }

        .tipTap-viewer .ProseMirror table th {
          font-weight: 600;
          text-align: left;
          background-color: hsl(var(--muted) / 0.3);
        }

        .tipTap-viewer .ProseMirror table .selectedCell:after {
          z-index: 2;
          position: absolute;
          content: "";
          left: 0;
          right: 0;
          top: 0;
          bottom: 0;
          background: hsl(var(--primary) / 0.1);
          pointer-events: none;
        }

        .tipTap-viewer .ProseMirror table .column-resize-handle {
          position: absolute;
          right: -2px;
          top: 0;
          bottom: -2px;
          width: 4px;
          background-color: hsl(var(--primary));
          pointer-events: none;
        }

        /* Table wrapper for overflow */
        .tipTap-viewer .ProseMirror .tableWrapper {
          overflow-x: auto;
          margin: 1rem 0;
        }

        /* Syntax highlighting colors */
        .tipTap-viewer .ProseMirror .hljs {
          background: transparent;
          color: inherit;
        }

        .tipTap-viewer .ProseMirror .hljs-comment,
        .tipTap-viewer .ProseMirror .hljs-quote {
          color: #7ee787;
          font-style: italic;
        }

        .tipTap-viewer .ProseMirror .hljs-keyword,
        .tipTap-viewer .ProseMirror .hljs-selector-tag,
        .tipTap-viewer .ProseMirror .hljs-subst {
          color: #ff7b72;
        }

        .tipTap-viewer .ProseMirror .hljs-number,
        .tipTap-viewer .ProseMirror .hljs-literal,
        .tipTap-viewer .ProseMirror .hljs-variable,
        .tipTap-viewer .ProseMirror .hljs-template-variable,
        .tipTap-viewer .ProseMirror .hljs-tag .hljs-attr {
          color: #79c0ff;
        }

        .tipTap-viewer .ProseMirror .hljs-string,
        .tipTap-viewer .ProseMirror .hljs-doctag {
          color: #a5d6ff;
        }

        .tipTap-viewer .ProseMirror .hljs-title,
        .tipTap-viewer .ProseMirror .hljs-section,
        .tipTap-viewer .ProseMirror .hljs-selector-id {
          color: #d2a8ff;
          font-weight: bold;
        }

        .tipTap-viewer .ProseMirror .hljs-type,
        .tipTap-viewer .ProseMirror .hljs-class .hljs-title {
          color: #d2a8ff;
        }

        .tipTap-viewer .ProseMirror .hljs-tag,
        .tipTap-viewer .ProseMirror .hljs-name,
        .tipTap-viewer .ProseMirror .hljs-attribute {
          color: #7ee787;
          font-weight: normal;
        }

        .tipTap-viewer .ProseMirror .hljs-regexp,
        .tipTap-viewer .ProseMirror .hljs-link {
          color: #ffa657;
        }

        .tipTap-viewer .ProseMirror .hljs-symbol,
        .tipTap-viewer .ProseMirror .hljs-bullet {
          color: #79c0ff;
        }

        .tipTap-viewer .ProseMirror .hljs-built_in,
        .tipTap-viewer .ProseMirror .hljs-builtin-name {
          color: #ffa657;
        }

        .tipTap-viewer .ProseMirror .hljs-meta {
          color: #7ee787;
        }

        .tipTap-viewer .ProseMirror .hljs-deletion {
          background: #ffeef0;
        }

        .tipTap-viewer .ProseMirror .hljs-addition {
          background: #e6ffed;
        }

        .tipTap-viewer .ProseMirror .hljs-emphasis {
          font-style: italic;
        }

        .tipTap-viewer .ProseMirror .hljs-strong {
          font-weight: bold;
        }

        /* Blockquotes */
        .tipTap-viewer .ProseMirror blockquote {
          border-left: 3px solid var(--primary);
          padding-left: 0.75rem;
          margin-top: 0.5rem;
          margin-bottom: 0.5rem;
          color: var(--muted-foreground);
          font-style: italic;
        }

        /* Lists */
        .tipTap-viewer .ProseMirror ul,
        .tipTap-viewer .ProseMirror ol {
          margin-top: 0.5rem;
          margin-bottom: 0.5rem;
          padding-left: 1.5rem;
        }

        .tipTap-viewer .ProseMirror li {
          margin-top: 0.25rem;
          margin-bottom: 0.25rem;
        }

        /* Links */
        .tipTap-viewer .ProseMirror a {
          color: var(--primary);
          text-decoration: underline;
          text-decoration-color: var(--primary) / 30%;
        }

        .tipTap-viewer .ProseMirror a:hover {
          text-decoration-color: var(--primary);
        }

        /* Horizontal rules */
        .tipTap-viewer .ProseMirror hr {
          border: none;
          border-top: 1px solid var(--border);
          margin-top: 1rem;
          margin-bottom: 1rem;
        }

        /* Strong and emphasis */
        .tipTap-viewer .ProseMirror strong {
          font-weight: 700;
        }

        .tipTap-viewer .ProseMirror em {
          font-style: italic;
        }

        /* Strikethrough */
        .tipTap-viewer .ProseMirror s {
          text-decoration: line-through;
        }

        /* Images */
        .tipTap-viewer .ProseMirror img {
          max-width: 100%;
          height: auto;
          border-radius: 0.5rem;
          cursor: pointer;
          transition: all 0.2s;
        }

        .tipTap-viewer .ProseMirror img:hover {
          opacity: 0.9;
        }
      `}</style>
    </div>
  )
}
