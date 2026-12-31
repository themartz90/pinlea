import { Value } from '@sinclair/typebox/value'
import { describe, expect, it } from 'vitest'
import { CredentialsSchema, PreferencesSchema, routeSchemas, singlePreviewUrl, validateNoteMutation } from './index'

describe('API schemas', () => {
  it('rejects invalid credentials and unknown preference fields', () => {
    expect(Value.Check(CredentialsSchema, { username: 'm', password: 'short' })).toBe(false)
    expect(Value.Check(PreferencesSchema, {
      theme: 'system', layout: 'masonry', density: 'comfortable', unexpected: true
    })).toBe(false)
  })

  it('counts Unicode code points in titles for creation, editing and conversion', () => {
    const title = '📌'.repeat(1000)
    expect(() => validateNoteMutation('create', { type: 'text', title })).not.toThrow()
    expect(() => validateNoteMutation('update', { title })).not.toThrow()
    expect(() => validateNoteMutation('convert', { source: 'Task', metadata: { title } })).not.toThrow()
    expect(() => validateNoteMutation('create', { type: 'text', title: title + 'x' })).toThrow('/title')
    expect(() => validateNoteMutation('update', { title: 'x'.repeat(1001) })).toThrow('/title')
    expect(() => validateNoteMutation('convert', { source: 'Task', metadata: { title: title + 'x' } })).toThrow('/metadata/title')
    expect(() => validateNoteMutation('update', { title, pinned: 'no' })).toThrow('/pinned')
    expect(() => validateNoteMutation('create', { type: 'text', title: 12 })).toThrow('/title')
  })

  it('documents success, error, and idempotency contracts', () => {
    expect(routeSchemas.createToken.response[201]).toBeDefined()
    expect(routeSchemas.createToken.response[409]).toBeDefined()
    expect(routeSchemas.preferences.headers.required).toEqual(['idempotency-key'])
    expect(routeSchemas.preferences.headers.properties['if-match']).toBeDefined()
  })
})

describe('singlePreviewUrl', () => {
  it('extracts the first safe web URL from standalone and mixed-text notes', () => {
    expect(singlePreviewUrl(' https://example.com/a#private ')).toBe('https://example.com/a')
    expect(singlePreviewUrl(' https://example.com/a#private ', true)).toBe('https://example.com/a#private')
    expect(singlePreviewUrl('Test\nhttps://x.com/user/status/123?s=09')).toBe('https://x.com/user/status/123?s=09')
    expect(singlePreviewUrl('Check this: https://example.com/article.')).toBe('https://example.com/article')
    expect(singlePreviewUrl('Read (https://en.wikipedia.org/wiki/Rust_(programming_language)) today!')).toBe('https://en.wikipedia.org/wiki/Rust_(programming_language)')
    expect(singlePreviewUrl('First https://example.com/a and second https://example.com/b')).toBe('https://example.com/a')
  })

  it('ignores URLs with credentials, non-default ports, or unsupported schemes', () => {
    expect(singlePreviewUrl('https://user:pass@example.com')).toBeNull()
    expect(singlePreviewUrl('https://example.com:8443/path')).toBeNull()
    expect(singlePreviewUrl('See file:///etc/passwd or mailto:test@example.com')).toBeNull()
    expect(singlePreviewUrl('Skip https://user:pass@example.com and use https://example.com/ok')).toBe('https://example.com/ok')
  })
})
