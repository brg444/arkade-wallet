import { MnemonicIdentity, PasskeyUnconfirmed, PrfUnavailable, type WebAuthnClient } from '@arkade-os/sdk'
import { hex } from '@scure/base'
import { generateMnemonic } from '@scure/bip39'
import { wordlist } from '@scure/bip39/wordlists/english'

/** Passkeys made on arkade.money or any of its subdomains belong to arkade.money, so they work across them. */
export const passkeyRpId = (hostname: string = window.location.hostname): string =>
  hostname === 'arkade.money' || hostname.endsWith('.arkade.money') ? 'arkade.money' : hostname

/**
 * A wallet behind a passkey. With PRF the words are derived from the passkey and nothing secret is
 * stored; without it the same passkey's user handle is the password that encrypts random words,
 * as the existing biometrics unlock does.
 */
export type PasskeyWallet = { mnemonic: string; passkeyId: string; passkeyRpId: string; passkeyName: string } & (
  | { prf: true }
  | { prf: false; password: string }
)

/**
 * A new passkey that could not be confirmed as PRF-capable or PRF-incapable (e.g. first use cancelled,
 * inconsistent PRF output, or missing PRF extension results). It may still derive PRF words on another
 * device, so tying random local words to it could let "Log in with passkey" open a different empty wallet.
 */
export class PasskeyNotConfirmed extends Error {
  name = 'PasskeyNotConfirmed'
  constructor(readonly passkeyName: string) {
    super('Passkey was not confirmed')
  }
}

export async function createPasskeyWallet(
  isMainnet: boolean,
  client?: WebAuthnClient,
  rpId: string = passkeyRpId(),
): Promise<PasskeyWallet> {
  const handle = crypto.getRandomValues(new Uint8Array(21))
  const passkeyName = `Arkade wallet · ${hex.encode(handle).slice(0, 8)}`
  try {
    const made = await MnemonicIdentity.createPasskey({
      rp: { id: rpId, name: 'Arkade' },
      // Unique: some authenticators silently replace a passkey with the same name for the same site.
      userName: passkeyName,
      userId: handle,
      client,
      isMainnet,
    })
    return {
      prf: true,
      mnemonic: made.mnemonic,
      passkeyId: hex.encode(made.credentialId),
      passkeyRpId: rpId,
      passkeyName,
    }
  } catch (e) {
    if (e instanceof PasskeyUnconfirmed) throw new PasskeyNotConfirmed(passkeyName)
    if (!(e instanceof PrfUnavailable) || !e.credentialId) throw e
    // Only `unsupported` (authenticator explicitly reported PRF off at creation) guarantees this
    // passkey will never derive PRF words elsewhere; every other reason (e.g. `secret-changed`,
    // `unknown`, `no-secret`, `malformed`, or unset) must refuse fallback to avoid split wallets.
    if (e.reason !== 'unsupported') throw new PasskeyNotConfirmed(passkeyName)
    return {
      prf: false,
      mnemonic: generateMnemonic(wordlist),
      password: hex.encode(handle),
      passkeyId: hex.encode(e.credentialId),
      passkeyRpId: rpId,
      passkeyName,
    }
  }
}

/** The words of a PRF passkey wallet, derived again from its passkey. */
export async function passkeyMnemonic(
  wallet: { passkeyId?: string; passkeyRpId?: string },
  isMainnet: boolean,
  client?: WebAuthnClient,
): Promise<string> {
  if (!wallet.passkeyId) throw new Error('Missing passkey id')
  const { mnemonic } = await MnemonicIdentity.fromPasskey({
    rpId: wallet.passkeyRpId ?? passkeyRpId(),
    credentialIds: [hex.decode(wallet.passkeyId)],
    client,
    isMainnet,
  })
  return mnemonic
}

/** Any passkey for this site that derives words, chosen by the user: a wallet on a device that never held it. */
export async function loginWithPasskey(
  isMainnet: boolean,
  client?: WebAuthnClient,
  rpId: string = passkeyRpId(),
): Promise<{ mnemonic: string; passkeyId: string; passkeyRpId: string }> {
  const { mnemonic, credentialId } = await MnemonicIdentity.fromPasskey({ rpId, client, isMainnet })
  return { mnemonic, passkeyId: hex.encode(credentialId), passkeyRpId: rpId }
}
