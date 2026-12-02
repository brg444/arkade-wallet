import { describe, expect, it } from 'vitest'
import fixtures from '../fixtures.json'
import { arkNoteInUrl, isArkNote } from '../../lib/arknote'

describe('arknote utilities', () => {
  describe('isArkNote', () => {
    it('should return true for a valid ark note', () => {
      expect(isArkNote(fixtures.lib.arknote)).toBe(true)
    })

    it('should return false for an invalid ark note', () => {
      expect(isArkNote('invalidArkNote')).toBe(false)
    })
  })

  describe('arkNoteInUrl', () => {
    it('consumes a launch-stashed ark note once when stripped early by bootstrap (#45)', () => {
      const win = window as Window & { __ARKADE_LAUNCH__?: { search?: string; hash?: string } }
      win.__ARKADE_LAUNCH__ = { hash: `#${fixtures.lib.arknote}` }
      expect(arkNoteInUrl()).toBe(fixtures.lib.arknote)
      expect(win.__ARKADE_LAUNCH__).toBeUndefined()
      expect(arkNoteInUrl()).toBe('')
    })
  })
})
