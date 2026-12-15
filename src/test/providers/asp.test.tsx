import { act, render, waitFor } from '@testing-library/react'
import { useContext } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { OperatorContext, OperatorProvider, type OperatorInfo } from '../../providers/operator'
import { ConfigContext } from '../../providers/config'
import { emptyOperatorInfo, getOperatorInfo } from '../../lib/operator'
import { readAspInfoSnapshot, saveAspInfoSnapshot } from '../../lib/bootCache'
import { gitCommit } from '../../_gitCommit'
import { mockConfigContextValue } from '../screens/mocks'

vi.mock('../../lib/operator', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/operator')>()),
  getOperatorInfo: vi.fn(),
}))

const SERVER = mockConfigContextValue.config.operatorUrl
const answer = (dust: bigint): OperatorInfo => ({
  ...emptyOperatorInfo,
  url: SERVER,
  network: 'mutinynet',
  signerPubkey: '02'.repeat(33),
  dust,
})

let asp: React.ContextType<typeof OperatorContext>
function Capture() {
  asp = useContext(OperatorContext)
  return null
}
const mount = () =>
  render(
    <ConfigContext.Provider value={mockConfigContextValue}>
      <OperatorProvider>
        <Capture />
      </OperatorProvider>
    </ConfigContext.Provider>,
  )

/** A request the test answers when it chooses to. */
const pending = () => {
  let resolve: (info: OperatorInfo) => void = () => {}
  vi.mocked(getOperatorInfo).mockReturnValueOnce(new Promise<OperatorInfo>((r) => (resolve = r)))
  return (info: OperatorInfo) => act(async () => resolve(info))
}

beforeEach(() => {
  localStorage.clear()
  vi.clearAllMocks()
})

describe('server info at boot', () => {
  it('has nothing until the server answers on a first visit', async () => {
    const respond = pending()

    mount()
    expect(asp.operatorInfo.signerPubkey).toBe('')

    await respond(answer(330n))
    expect(asp.operatorInfo.dust).toBe(330n)
  })

  it("starts a returning visit from the server's last answer, then takes the live one", async () => {
    saveAspInfoSnapshot(answer(330n), gitCommit)
    const respond = pending()

    mount()

    // Before any answer: enough is known to start loading the wallet.
    expect(asp.operatorInfo.network).toBe('mutinynet')
    expect(asp.operatorInfo.dust).toBe(330n)

    await respond(answer(450n))
    expect(asp.operatorInfo.dust).toBe(450n)
  })

  it('keeps the live answer for the next visit', async () => {
    const respond = pending()
    mount()

    await respond(answer(450n))

    expect(readAspInfoSnapshot(SERVER, gitCommit)?.dust).toBe(450n)
  })

  it('still reports an unreachable server, whatever it answered last time', async () => {
    saveAspInfoSnapshot(answer(330n), gitCommit)
    const respond = pending()
    mount()

    await respond({ ...emptyOperatorInfo, url: SERVER, unreachable: true })

    await waitFor(() => expect(asp.operatorInfo.unreachable).toBe(true))
    expect(asp.operatorInfo.signerPubkey).toBe('')
    // The last good answer stays for a later visit; an outage is not an answer.
    expect(readAspInfoSnapshot(SERVER, gitCommit)?.dust).toBe(330n)
  })

  // Effects keyed on the whole object (the rollover thresholds) ran again for every returning visit,
  // asking the worker for every coin, though the live answer said nothing new.
  it('keeps the cached object when the live answer says the same thing', async () => {
    saveAspInfoSnapshot(answer(330n), gitCommit)
    const respond = pending()
    mount()
    const cached = asp.operatorInfo

    await respond(answer(330n))
    expect(asp.operatorInfo).toBe(cached)
  })

  it('takes the live answer when it differs from the cached one', async () => {
    saveAspInfoSnapshot(answer(330n), gitCommit)
    const respond = pending()
    mount()

    await respond(answer(500n))
    expect(asp.operatorInfo.dust).toBe(500n)
  })
})
