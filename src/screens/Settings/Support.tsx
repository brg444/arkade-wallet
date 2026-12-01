import { useMemo, useState } from 'react'
import Header from './Header'
import Content from '../../components/Content'
import Padded from '../../components/Padded'
import FlexCol from '../../components/FlexCol'
import Text, { TextSecondary } from '../../components/Text'
import Button from '../../components/Button'
import ButtonsOnBottom from '../../components/ButtonsOnBottom'
import ErrorMessage from '../../components/Error'
import { getChatwootLocale, getChatwootVars, getChatwootWidgetUrl } from '../../lib/chatwoot'
import { useTranslation } from '../../providers/language'

export default function Support() {
  const { language, t } = useTranslation()
  const [chatOpen, setChatOpen] = useState(false)

  const widgetUrl = useMemo(() => getChatwootWidgetUrl(getChatwootVars(), getChatwootLocale(language)), [language])
  const error = widgetUrl ? '' : t('settings.supportChatNotConfigured')

  const Section = ({ title, text }: { title: string; text: string }) => (
    <FlexCol gap='0.5rem'>
      <Text thin>{title}</Text>
      <TextSecondary>{text}</TextSecondary>
    </FlexCol>
  )

  if (chatOpen && widgetUrl) {
    return (
      <>
        <Header text={t('settings.support')} backFunc={() => setChatOpen(false)} />
        <Content>
          <iframe
            src={widgetUrl}
            title={t('settings.support')}
            style={{ width: '100%', height: '100%', border: 0 }}
            referrerPolicy='no-referrer'
            sandbox='allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox'
          />
        </Content>
      </>
    )
  }

  return (
    <>
      <Header text={t('settings.support')} back />
      <Content>
        <Padded>
          <FlexCol gap='1rem'>
            <ErrorMessage error={Boolean(error)} text={error} />
            <Section title={t('settings.customerSupport')} text={t('settings.customerSupportText')} />
            <Section title={t('settings.secureChat')} text={t('settings.secureChatText')} />
            <Section title={t('settings.bugReports')} text={t('settings.bugReportsText')} />
            <Section title={t('settings.trackProgress')} text={t('settings.trackProgressText')} />
          </FlexCol>
        </Padded>
      </Content>
      <ButtonsOnBottom>
        {error ? null : <Button onClick={() => setChatOpen(true)} label={t('settings.openSupportChat')} />}
      </ButtonsOnBottom>
    </>
  )
}
