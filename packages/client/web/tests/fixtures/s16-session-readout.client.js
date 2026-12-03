// reuse-exempt: Synthetic external module for the production loader and session slot regression.
window.__ModuleLoader__.load({
  id: 's16-session-readout-fixture',
  factory(require) {
    const { createElement } = require('react')
    return {
      name: 's16-session-readout-fixture',
      inject: ['slots', 'locale'],
      apply(ctx) {
        const locale = 's16-session-readout-fixture'
        ctx.effect(() => ctx.locale.register(locale, { en: { credits: 'Fixture credits' } }))
        ctx.slots.inject('conversation.input.right', () =>
          ctx.slots.register({
            name: 'conversation.input.right',
            id: 'dsh-connect-workbuddy-composer-credits',
            locale,
          }, function FixtureReadout({ useProjection, t }) {
            const selection = useProjection('modelSelection')
            if (selection?.next?.provider !== 'workbuddy') return null
            return createElement('span', { className: 'dsm-workbuddy-composer-credits' },
              createElement('button', { type: 'button', className: 'dsm-workbuddy-composer-credits-trigger' },
                t('credits')))
          }),
        )
      },
    }
  },
})
