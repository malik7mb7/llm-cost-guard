# Contributing

Thank you for taking the time to help. Small, focused contributions are the easiest to review and merge.

## Report a bug or ask for a feature

Open an issue and pick the right form. For bugs, include the steps to reproduce, what you expected, and what happened.

For security problems, do not open a public issue. Follow [SECURITY.md](SECURITY.md) instead.

## Make a change

1. Fork the repository and create a branch from `main`.
2. Install Node.js 22 or newer.
3. Make your change. Keep it small and on one topic.
4. Run the checks:

   ```bash
   npm test
   npm run readme:check
   ```

5. Add a line to the `Unreleased` section of [CHANGELOG.md](CHANGELOG.md) if users will notice the change.
6. Open a pull request and fill in the template.

## Style

- Follow the settings in `.editorconfig`.
- Write clear names and short functions. Add a test for every bug fix and new feature.
- Write documentation in plain English. Short sentences are better than long ones.

By contributing, you agree that your work is licensed under the [MIT License](LICENSE) of this project.
