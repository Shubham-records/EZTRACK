---
trigger: always_on
---

# Project UI Rules

## Notifications
- **Do NOT use native alerts**: Avoid `alert()`, `prompt()`, or `confirm()` unless absolutely necessary for debugging.
- **Use Toasts**: Use the `useToast` hook (`showToast`) for all user notifications (success, error, warning, info).
  - Example: `showToast('Saved successfully', 'success')`

## Modals
- **Use Modals for Input**: When requiring user input (e.g., creating a new item, confirm deletion with consequence), use a custom Modal component.
- **Backdrop Blur**: Use `backdrop-blur-sm` for modal backgrounds to maintain focus.
- **Animation**: Ensure modals have smooth open/close transitions (if using a library that supports it).

## Styling
- **Tailwind CSS**: Use Tailwind utility classes for all styling.
- **Consistency**:
  - Buttons: Use consistent padding (`px-4 py-2`), rounded corners (`rounded-lg`), and hover effects.
  - Inputs: Use standard input styling (`border-zinc-200 dark:border-zinc-700`, `focus:ring-2`, `focus:ring-primary`, `outline-none`).
  - Font: Use `font-body` or standard sans-serif.

## Code Structure
- **State**: Manage local UI state (modals open/close) within the component using that modal.
