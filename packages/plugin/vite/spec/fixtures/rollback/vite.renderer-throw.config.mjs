/* eslint-disable */
// Fails while the dev server resolves its config, before it listens.
export default {
  plugins: [
    {
      name: 'renderer-config-failure',
      configResolved() {
        throw new Error('renderer config boom');
      },
    },
  ],
};
