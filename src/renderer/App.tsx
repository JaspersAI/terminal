import { type ReactElement } from 'react'
import { needsTermsAcceptance } from '../shared/app/jaspers'
import { MAIN_WINDOW } from '../shared/grid/windows'
import { useAppState } from './lib/state'
import { Home } from './screens/Home'
import { Onboarding } from './screens/Onboarding'
import { TermsDialog } from './screens/Welcome'

/**
 * Picks the screen from app state and which window this is. First launch opens directly to the
 * single-screen Jaspers One Sign-In (`Onboarding`), which carries inline Terms & Privacy consent;
 * already-onboarded installs whose Terms version bumped see `TermsDialog` once over `Home`.
 */
export function App(): ReactElement {
  const app = useAppState()
  const needsTerms = app.onboardingComplete && needsTermsAcceptance(app, window.app.windowNumber)
  const screen = app.onboardingComplete ? <Home welcome={window.app.windowNumber === MAIN_WINDOW} /> : <Onboarding />
  return (
    <>
      <div inert={needsTerms} className="contents">
        {screen}
      </div>
      {needsTerms && <TermsDialog />}
    </>
  )
}
