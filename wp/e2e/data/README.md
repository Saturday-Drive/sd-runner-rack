# NF E2E Test Data

Test data repository for Ninja Forms E2E testing. This repository contains form configurations, submission data, and media files used by the [nf-e2e-testing-toolkit](https://github.com/Saturday-Drive/nf-e2e-testing-toolkit).

## Overview

The NF E2E Data Generator plugin (part of nf-e2e-testing-toolkit) downloads this repository's contents to generate test forms, submissions, and related data in WordPress environments during E2E testing.

## Collection Naming Convention

Collection folder names map directly to repository names by stripping the `ninja-forms-` prefix:

| Repository | Collection Folder |
|------------|------------------|
| `ninja-forms` (core) | `ninja-forms` |
| `ninja-forms-uploads` | `uploads` |
| `ninja-forms-stripe` | `stripe` |
| `ninja-forms-user-analytics` | `user-analytics` |
| `ninja-forms-paypal-express` | `paypal-express` |
| `ninja-forms-pdf-submissions` | `pdf-submissions` |

The e2e testing toolkit's `start` command automatically detects the current repository and generates data from the matching collection folder. If no matching folder exists, it falls back to `ninja-forms` (core).

## Repository Structure

```
nf-e2e-test-data/
├── README.md
├── ninja-forms/                          # Collection for Ninja Forms core
│   ├── ninja-forms-collection.json       # Collection configuration
│   ├── forms/                            # Form JSON exports
│   │   ├── 6149-submissions-page.json
│   │   └── ...
│   ├── submissions/                      # Submission data (optional)
│   │   └── 6149-submissions-page.json
│   ├── uploads/                          # File upload metadata (optional)
│   │   └── ...
│   └── medias/                           # Media files (optional)
│       └── ...
├── stripe/                               # Collection for Stripe add-on
│   ├── stripe-collection.json
│   ├── forms/
│   └── ...
├── uploads/                              # Collection for File Uploads add-on
├── pdf-submissions/                      # Collection for PDF Submissions add-on
├── paypal-express/                       # Collection for PayPal Express add-on
├── user-analytics/                       # Collection for User Analytics add-on
└── [other-collections]/
```

## Collection Configuration

Each collection folder must contain a `{collection-id}-collection.json` file that defines the available tests.

### Folder-Based Configuration (Recommended)

For simple setups where form filenames match submission filenames:

```json
{
  "id": "ninja-forms",
  "label": "Ninja Forms Core Tests",
  "description": "Test data for Ninja Forms core functionality"
}
```

The plugin will automatically detect forms by scanning the `forms/` directory. Submissions are matched by filename (e.g., `forms/my-form.json` pairs with `submissions/my-form.json`).

### JSON-Based Configuration

For more control over test definitions:

```json
{
  "id": "stripe",
  "label": "Stripe Add-on Tests",
  "description": "Test data for Stripe payment integration",
  "tests": {
    "basic-payment": {
      "label": "Basic Payment Form",
      "form-import-filename": "basic-payment-form.json",
      "submissions-import-filename": "basic-payment-submissions.json",
      "file-uploads-filename": ""
    },
    "recurring-subscription": {
      "label": "Recurring Subscription",
      "form-import-filename": "recurring-subscription.json",
      "submissions-import-filename": "",
      "file-uploads-filename": ""
    }
  }
}
```

## File Formats

### Form Files (`forms/*.json`)

Form files are standard Ninja Forms export files (`.nff` format or JSON). These can be exported from:
- WordPress Admin > Ninja Forms > Import/Export
- Or created programmatically

### Submission Files (`submissions/*.json`)

Array of submission objects where keys are field keys:

```json
[
  {
    "first_name": "John",
    "last_name": "Doe",
    "email": "john@example.com",
    "message": "Test submission 1"
  },
  {
    "first_name": "Jane",
    "last_name": "Smith",
    "email": "jane@example.com",
    "message": "Test submission 2"
  }
]
```

### Upload Files (`uploads/*.json`)

For tests requiring file upload data:

```json
[
  {
    "field_key": "file_upload_field",
    "file_name": "test-document.pdf",
    "file_url": "/wp-content/uploads/test-document.pdf"
  }
]
```

### Media Files (`medias/`)

Place any media files (images, PDFs, etc.) that need to be imported into the WordPress media library in this folder.

## Usage

### In nf-e2e-testing-toolkit

The test data is automatically synced when running:

```bash
# During start, config is synced automatically and the correct collection is generated
yarn nf-e2e start

# Or manually sync
npx @wordpress/env run cli wp nf-e2e sync_config
```

### WP-CLI Commands

```bash
# Generate all forms for a collection
wp nf-e2e generate ninja-forms

# Generate a single form
wp nf-e2e generate_data ninja-forms 6149-submissions-page.json

# Generate using JSON-based configuration
wp nf-e2e generate_by_json stripe

# Re-sync config files from this repository
wp nf-e2e sync_config --force
```

### In Cypress Tests

```javascript
// Generate entire collection
cy.generateTestData('ninja-forms');

// Generate single test
cy.generateSingleTest('ninja-forms', '6149-submissions-page');

// Visit auto-generated page
cy.visitTestPage('6149-submissions-page');
```

## Adding New Test Data

### 1. Create a New Collection

The folder name must match the repo suffix (e.g., for `ninja-forms-my-addon`, create `my-addon/`):

```bash
mkdir -p my-addon/{forms,submissions,medias}
```

### 2. Add Collection Configuration

Create `my-addon/my-addon-collection.json`:

```json
{
  "id": "my-addon",
  "label": "My Add-on Tests",
  "description": "Test data for My Add-on functionality"
}
```

### 3. Export Forms

1. Create test forms in WordPress
2. Export via Ninja Forms > Import/Export
3. Save JSON files to `my-addon/forms/`

### 4. Add Submission Data (Optional)

Create corresponding JSON files in `my-addon/submissions/` with test submission data.

### 5. Add Media Files (Optional)

Place any required media files in `my-addon/medias/`.

## Naming Conventions

- **Collection folders**: Must match repo name suffix after `ninja-forms-` (e.g., `uploads` for `ninja-forms-uploads`)
- **Collection IDs**: Same as folder name, lowercase with hyphens (e.g., `uploads`, `pdf-submissions`)
- **Form files**: descriptive names with ticket numbers if applicable (e.g., `6149-submissions-page.json`)
- **Submission files**: must match form filename exactly
- **Collection config**: `{collection-id}-collection.json`

## Contributing

1. Fork this repository
2. Create a feature branch
3. Add or modify test data following the structure above
4. Submit a pull request

## Related Repositories

- [nf-e2e-testing-toolkit](https://github.com/Saturday-Drive/nf-e2e-testing-toolkit) - E2E testing toolkit that uses this data
- [ninja-forms](https://github.com/Saturday-Drive/ninja-forms) - Ninja Forms core plugin
