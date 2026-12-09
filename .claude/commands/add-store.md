# Add Store

Add a new Shopify store to the Brand Agent test suite.

## Usage
```
/add-store <store-name> <store-url>
```

## Example
```
/add-store "My New Store" "https://my-new-store.myshopify.com/"
```

## Instructions

When the user runs this skill, do the following:

1. Parse the arguments:
   - `store-name`: display name for the store (used in test output)
   - `store-url`: full Shopify URL (must end with `/`)

2. Validate inputs:
   - URL should be a valid myshopify.com URL or custom domain
   - Name should not already exist in the sites array

3. Read `tests/ai-agent-shopping.spec.ts` to find the `sites` array.

4. Add the new store entry to the array:
   ```typescript
   {
     name: "<store-name>",
     url: "<store-url>",
   },
   ```

5. Also update `test-data/sites.json` if it exists to keep it in sync.

6. Confirm the change and tell the user to run `/run-tests "<store-name>"` to verify the new store passes all 4 TCs.

## Notes
- The URL will automatically have `?${process.env.URL_PARAMS || "setflight=test_traffic%2Caichat"}` appended at runtime
- Do NOT add the query parameters to the URL in the sites array — they are injected dynamically
- Test order matters: TC1 → TC2 → TC3 → TC4 share the same page/context

$ARGUMENTS
