import { afterEach, describe, expect, it, vi } from 'vitest'
import { authenticateUser, registerUser } from '../../lib/biometrics'

function base64Url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll('=', '')
    .replaceAll('+', '-')
    .replaceAll('/', '_')
}

function makeAuthData(flags: number): ArrayBuffer {
  const buf = new Uint8Array(37)
  buf[32] = flags
  return buf.buffer
}

describe('biometrics WebAuthn user verification enforcement', () => {
  const originalCredentials = navigator.credentials

  afterEach(() => {
    Object.defineProperty(navigator, 'credentials', {
      value: originalCredentials,
      configurable: true,
    })
  })

  it('requests userVerification: required on registerUser and rejects missing UV flag', async () => {
    const createMock = vi.fn(async ({ publicKey }: CredentialCreationOptions) => {
      expect(publicKey?.authenticatorSelection?.userVerification).toBe('required')
      const challenge = new Uint8Array(publicKey!.challenge as ArrayBuffer)
      const clientDataJSON = new TextEncoder().encode(
        JSON.stringify({
          type: 'webauthn.create',
          challenge: base64Url(challenge),
          origin: window.location.origin,
        }),
      ).buffer
      return {
        rawId: new Uint8Array([1, 2, 3, 4]).buffer,
        response: {
          clientDataJSON,
          getAuthenticatorData: () => makeAuthData(0x01), // UP only, UV clear
        },
      }
    })

    Object.defineProperty(navigator, 'credentials', {
      value: { create: createMock, get: vi.fn() },
      configurable: true,
    })

    await expect(registerUser()).rejects.toThrow('User verification required')
  })

  it('requests userVerification: required on authenticateUser and enforces UV flag on assertion', async () => {
    const makeGetMock = (flags: number) =>
      vi.fn(async ({ publicKey }: CredentialRequestOptions) => {
        expect(publicKey?.userVerification).toBe('required')
        const challenge = new Uint8Array(publicKey!.challenge as ArrayBuffer)
        const clientDataJSON = new TextEncoder().encode(
          JSON.stringify({
            type: 'webauthn.get',
            challenge: base64Url(challenge),
            origin: window.location.origin,
          }),
        ).buffer
        return {
          response: {
            clientDataJSON,
            authenticatorData: makeAuthData(flags),
            userHandle: new Uint8Array([0xde, 0xad, 0xbe, 0xef]).buffer,
          },
        }
      })

    // UP only (0x01) -> rejected
    Object.defineProperty(navigator, 'credentials', {
      value: { create: vi.fn(), get: makeGetMock(0x01) },
      configurable: true,
    })
    await expect(authenticateUser('aabb')).rejects.toThrow('User verification required')

    // UP + UV (0x05) -> accepted
    Object.defineProperty(navigator, 'credentials', {
      value: { create: vi.fn(), get: makeGetMock(0x05) },
      configurable: true,
    })
    await expect(authenticateUser('aabb')).resolves.toBe('deadbeef')
  })
})
