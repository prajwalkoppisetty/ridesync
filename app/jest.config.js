module.exports = {
  preset: '@react-native/jest-preset',
  transformIgnorePatterns: [
    'node_modules/(?!((jest-)?react-native|@react-native(-community|-async-storage)?|@rntp)/)',
  ],
  setupFilesAfterEnv: ['<rootDir>/jest.setup.js'],
};
