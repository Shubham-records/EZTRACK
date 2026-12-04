import React, { useRef } from 'react';
import { Camera, X } from 'lucide-react';

function getInitials(name) {
  return (
    (name || '')
      .trim()
      .split(/\s+/)
      .filter(Boolean)
      .map((w) => w[0])
      .join('')
      .slice(0, 2)
      .toUpperCase() || ''
  );
}

/**
 * Compact passport-sized photo picker matching the hover white-blur "Add Photo" pattern.
 * Default size w-28 h-36 (112x144px) is >=70% of a real 35x45mm passport photo.
 */
export default function PassportPhotoPicker({
  value = null,
  name = '',
  onSelect,
  onRemove,
  loading = false,
  disabled = false,
  size = 'passport',
  objectFit = 'cover',
  accept = 'image/jpeg,image/png,image/webp',
  testId = 'passport-photo-picker',
}) {
  const inputRef = useRef(null);
  const initials = getInitials(name);
  const sizeClass = size === 'square' ? 'w-32 h-32' : 'w-[114px] h-[146px]';
  const fitClass = objectFit === 'contain' ? 'object-contain p-1.5' : 'object-cover';

  const handleOpen = () => {
    if (disabled || loading) return;
    inputRef.current?.click();
  };

  const handleFileChange = (e) => {
    const file = e.target.files?.[0];
    if (file) {
      onSelect?.(file);
    }
    e.target.value = '';
  };

  return (
    <div className="inline-flex flex-col items-center">
      <div
        role="button"
        tabIndex={disabled ? -1 : 0}
        data-testid={testId}
        onClick={handleOpen}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            handleOpen();
          }
        }}
        className={`group relative ${sizeClass} rounded-xl overflow-hidden border border-zinc-200 dark:border-zinc-700 select-none transition-shadow ${
          disabled || loading ? 'opacity-60 cursor-not-allowed' : 'cursor-pointer hover:shadow-md'
        }`}
      >
        {value ? (
          <img src={value} alt={name || 'Photo'} className={`w-full h-full ${fitClass}`} />
        ) : (
          <div className="w-full h-full bg-[#e8d5c0] dark:bg-zinc-800 flex items-center justify-center relative">
            {initials ? (
              <span className="text-5xl font-bold text-white/90 dark:text-zinc-600 tracking-tight">
                {initials}
              </span>
            ) : (
              <Camera size={28} className="text-zinc-600/70 dark:text-zinc-300/70" />
            )}
          </div>
        )}

        {/* Theme-aware blur transparent overlay: white in light theme, grey in dark theme */}
        <div
          className={`absolute inset-0 flex items-center justify-center transition-all duration-150 ${
            value
              ? 'opacity-0 group-hover:opacity-100 bg-white/75 dark:bg-zinc-800/75 backdrop-blur-[2px]'
              : 'opacity-100 bg-white/15 dark:bg-zinc-900/25 group-hover:bg-white/75 dark:group-hover:bg-zinc-800/75 group-hover:backdrop-blur-[2px]'
          }`}
        >
          {loading ? (
            <div className="w-5 h-5 border-2 border-zinc-800 dark:border-zinc-200 border-t-transparent rounded-full animate-spin" />
          ) : (
            <span className="text-sm font-semibold text-zinc-900 dark:text-zinc-100 tracking-tight px-2 text-center">
              Add Photo
            </span>
          )}
        </div>

        {/* Subtle hover-only remove button when photo exists */}
        {value && onRemove && !loading && !disabled && (
          <button
            type="button"
            aria-label="Remove photo"
            data-testid={`${testId}-remove`}
            onClick={(e) => {
              e.stopPropagation();
              onRemove();
            }}
            className="absolute top-1.5 right-1.5 z-10 w-5 h-5 rounded-full bg-zinc-900/70 text-white flex items-center justify-center opacity-0 group-hover:opacity-100 hover:bg-rose-600 transition-all"
          >
            <X size={12} />
          </button>
        )}
      </div>

      <input
        ref={inputRef}
        type="file"
        accept={accept}
        onChange={handleFileChange}
        className="hidden"
      />
    </div>
  );
}
