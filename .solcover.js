module.exports = {
  istanbulReporter: ['html', 'lcov', 'text', 'json'],
  skipFiles: [
    "mocks",
    "others",
    "vaults/OmniVaultCreator.sol",
    "vaults/OmniVaultExecutor.sol",
    "vaults/OmniVaultExecutorSub.sol",
    "vaults/OmniVaultManager.sol",
  ],
  mocha: {
    grep: "@skip-on-coverage", // Find everything with this tag
    invert: true // Run the grep's inverse set.
  },
  configureYulOptimizer: true
};
