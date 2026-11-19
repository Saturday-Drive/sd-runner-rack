# Contributing to Ninja Forms E2E Testing Toolkit

Thank you for your interest in contributing! This document provides guidelines for contributing to this project.

## 🤝 How to Contribute

### Reporting Issues

Before creating an issue, please:

1. Check existing issues to avoid duplicates
2. Provide a clear, descriptive title
3. Include steps to reproduce
4. Specify your environment (OS, Node version, etc.)
5. Include relevant logs or screenshots

### Suggesting Features

Feature requests are welcome! Please:

1. Check if the feature already exists
2. Clearly describe the use case
3. Explain why it would be useful
4. Consider backward compatibility

### Pull Requests

1. **Fork the repository**
   ```bash
   git clone https://github.com/Saturday-Drive/nf-e2e-testing-toolkit.git
   cd nf-e2e-testing-toolkit
   ```

2. **Create a feature branch**
   ```bash
   git checkout -b feature/your-feature-name
   ```

3. **Make your changes**
   - Follow existing code style
   - Add tests if applicable
   - Update documentation

4. **Test your changes**
   ```bash
   # Test CLI commands
   npm link
   nf-e2e --version

   # Test in a sample project
   cd /path/to/test-project
   npm link @ninja-forms/e2e-testing-toolkit
   yarn nf-e2e-setup
   ```

5. **Commit with clear messages**
   ```bash
   git add .
   git commit -m "feat: add new feature X"
   ```

6. **Push and create PR**
   ```bash
   git push origin feature/your-feature-name
   ```

## 📝 Commit Message Convention

We use conventional commits:

- `feat:` - New feature
- `fix:` - Bug fix
- `docs:` - Documentation changes
- `style:` - Code style changes (formatting, etc.)
- `refactor:` - Code refactoring
- `test:` - Adding or updating tests
- `chore:` - Maintenance tasks

Examples:
```
feat: add support for custom wp-env ports
fix: resolve timeout issue in test runner
docs: update installation instructions
```

## 🏗️ Development Setup

### Prerequisites

- Node.js >= 18.0.0
- npm >= 9.0.0
- Git
- Docker (for testing wp-env integration)

### Local Development

```bash
# Clone the repository
git clone https://github.com/Saturday-Drive/nf-e2e-testing-toolkit.git
cd nf-e2e-testing-toolkit

# Install dependencies
npm install

# Link for local testing
npm link

# Test in another project
cd /path/to/test-project
npm link @ninja-forms/e2e-testing-toolkit
```

### Project Structure

```
nf-e2e-testing-toolkit/
├── bin/          # CLI executables
├── lib/          # Core library code
├── config/       # Default configurations
├── scripts/      # Shell scripts
├── templates/    # Template files
└── docs/         # Additional documentation
```

## ✅ Testing

### Manual Testing

1. **Test CLI commands**
   ```bash
   yarn nf-e2e --help
   yarn nf-e2e-setup
   yarn nf-e2e-test
   yarn nf-e2e-cleanup
   ```

2. **Test in real project**
   - Create a test WordPress plugin
   - Run setup
   - Create tests
   - Run tests
   - Verify cleanup

3. **Test GitHub installation**
   ```bash
   npm install github:Saturday-Drive/nf-e2e-testing-toolkit#your-branch
   ```

### Automated Testing

Currently, testing is primarily manual. We welcome contributions for:

- Unit tests for JavaScript modules
- Integration tests for CLI commands
- E2E tests for the toolkit itself

## 📚 Documentation

When adding features:

1. Update [README.md](README.md)
2. Update [CHANGELOG.md](CHANGELOG.md)
3. Add JSDoc comments to code
4. Update CLI help text if applicable
5. Add examples if helpful

## 🔍 Code Style

- Use consistent indentation (2 spaces)
- Use meaningful variable names
- Add comments for complex logic
- Follow existing patterns in the codebase
- Use semicolons consistently
- Keep functions small and focused

### JavaScript Style

```javascript
// Good
async function setupProject(options = {}) {
  const targetDir = options.dir || process.cwd();
  // ... implementation
}

// Avoid
async function setup(opts) {
  let dir = opts.dir ? opts.dir : process.cwd()
  // ... implementation
}
```

### Shell Script Style

```bash
# Good
function validate_input() {
    local input="$1"
    local input_name="$2"

    if [ -z "$input" ]; then
        echo "Error: $input_name is required"
        return 1
    fi

    return 0
}

# Avoid
validate_input() {
if [ -z "$1" ]
then
echo "Error"
fi
}
```

## 🐛 Debugging

### Enable Debug Output

```bash
# Enable verbose logging
DEBUG=* yarn nf-e2e-test

# Node.js debugging
node --inspect-brk bin/cli.js test
```

### Common Issues

- **CLI not found**: Run `npm link` in toolkit directory
- **Permission denied**: Run `chmod +x bin/*.js scripts/*.sh`
- **Module not found**: Run `npm install` in toolkit directory

## 🌟 Areas for Contribution

We especially welcome contributions in:

- **Testing**: Unit and integration tests
- **Documentation**: Tutorials, examples, guides
- **Features**: New CLI commands, Cypress commands
- **Bug fixes**: Check open issues
- **Performance**: Speed improvements
- **CI/CD**: GitHub Actions improvements
- **Cross-platform**: Windows compatibility

## 📋 Checklist for PRs

Before submitting:

- [ ] Code follows project style
- [ ] All CLI commands tested
- [ ] Documentation updated
- [ ] CHANGELOG.md updated
- [ ] Commit messages follow convention
- [ ] No sensitive data in commits
- [ ] Branch is up-to-date with main

## 🎉 Recognition

Contributors will be:

- Listed in CONTRIBUTORS.md (coming soon)
- Mentioned in release notes
- Credited in CHANGELOG.md

## 📞 Questions?

- Open a discussion on GitHub
- Ask in pull request comments
- Contact: support@ninjaforms.com

## 📄 License

By contributing, you agree that your contributions will be licensed under the GPL-2.0-or-later license.

---

Thank you for contributing to make E2E testing better for the Ninja Forms ecosystem! 🚀
