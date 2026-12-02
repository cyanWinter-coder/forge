/* eslint-disable */
// Fails the plugin's config validator: ESM output forced into a `.cjs` file.
export default {
  build: {
    lib: {
      entry: 'src/main.js',
      fileName: () => '[name].cjs',
      formats: ['es'],
    },
  },
};
