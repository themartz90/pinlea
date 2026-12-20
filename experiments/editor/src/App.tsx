import { EditorContent, useEditor } from '@tiptap/react'
import { useState } from 'react'
import corpus from '../acceptance-corpus.json'
import { editorExtensions, markdownToDocument } from './content'

export function App() {
  const [sourceMode, setSourceMode] = useState(false)
  const [sourceDraft, setSourceDraft] = useState('')
  const [error, setError] = useState('')
  const editor = useEditor({
    extensions: editorExtensions,
    content: corpus[0].markdown,
    contentType: 'markdown',
  })

  function toggleMode() {
    if (!editor) return

    if (!sourceMode) {
      setSourceDraft(editor.getMarkdown())
      setError('')
      setSourceMode(true)
      return
    }

    try {
      const document = markdownToDocument(sourceDraft)
      editor.commands.setContent(document)
      setError('')
      setSourceMode(false)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'The source could not be converted.')
    }
  }

  return (
    <main>
      <p className="eyebrow">OpenKeep CP01 experiment</p>
      <h1>Editor feasibility</h1>
      <p className="intro">Disposable harness for the restricted rich-text and Markdown contract.</p>

      <section className="editor-panel" aria-label="Editor experiment">
        <div className="toolbar" role="toolbar" aria-label="Formatting">
          <button type="button" onClick={() => editor?.chain().focus().toggleBold().run()}>Bold</button>
          <button type="button" onClick={() => editor?.chain().focus().toggleItalic().run()}>Italic</button>
          <button type="button" onClick={() => editor?.chain().focus().toggleUnderline().run()}>Underline</button>
          <button type="button" onClick={() => editor?.commands.undo()}>Undo</button>
          <button type="button" onClick={() => editor?.commands.redo()}>Redo</button>
          <button type="button" className="mode" onClick={toggleMode}>
            {sourceMode ? 'Rich text' : 'Markdown source'}
          </button>
        </div>

        {error && <p className="error" role="alert">{error}</p>}
        {sourceMode ? (
          <textarea
            aria-label="Markdown source editor"
            data-testid="source-editor"
            value={sourceDraft}
            onChange={(event) => setSourceDraft(event.target.value)}
            spellCheck={false}
          />
        ) : (
          <EditorContent editor={editor} data-testid="rich-editor" />
        )}
      </section>
      <p className="note">This experiment stores nothing and makes no network requests.</p>
    </main>
  )
}
