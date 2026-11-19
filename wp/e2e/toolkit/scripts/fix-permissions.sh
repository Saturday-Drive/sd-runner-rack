#!/bin/bash

# Fix permissions for .nf-e2e-cache directory
# This script removes root-owned cache directories that prevent normal operation

set -e

echo "🔧 Fixing .nf-e2e-cache permissions..."
echo ""

# Get the current directory
CURRENT_DIR=$(pwd)
CACHE_DIR="$CURRENT_DIR/.nf-e2e-cache"

# Check if cache directory exists
if [ -d "$CACHE_DIR" ]; then
    echo "📁 Found cache directory: $CACHE_DIR"

    # Check if we need sudo
    if [ -w "$CACHE_DIR" ]; then
        echo "✅ You already have write access, removing cache..."
        rm -rf "$CACHE_DIR"
    else
        echo "⚠️  Cache directory requires elevated permissions"
        echo "   Running: sudo rm -rf $CACHE_DIR"
        echo ""
        sudo rm -rf "$CACHE_DIR"
    fi

    echo "✅ Cache directory removed successfully"
else
    echo "✅ Cache directory doesn't exist (nothing to fix)"
fi

echo ""

# Also offer to clean wp-env
echo "Do you also want to clean wp-env data? (y/N)"
read -r response

if [[ "$response" =~ ^([yY][eE][sS]|[yY])$ ]]; then
    echo ""
    echo "🧹 Cleaning wp-env data..."

    if [ -d "$HOME/wp-env" ]; then
        echo "   Removing: $HOME/wp-env"
        sudo rm -rf "$HOME/wp-env"
        echo "✅ wp-env data removed"
    else
        echo "✅ No wp-env data found"
    fi

    # Also run wp-env clean
    echo ""
    echo "   Running: npx wp-env clean all"
    npx wp-env clean all 2>/dev/null || true
fi

echo ""
echo "✅ Done! You can now run: yarn nf-e2e start"
echo ""
