"use client";
import React from 'react';
import Link from 'next/link';
import { X, LogIn, UserPlus, LayoutDashboard, Home, Info } from 'lucide-react';

export default function MobileMenu({ isOpen, onClose, isLoggedIn, type = 'main' }) {
  if (!isOpen) return null;

  return (
    <div className="fixed inset-0 z-[100] bg-[#050505]/70 backdrop-blur-2xl flex flex-col animate-in fade-in slide-in-from-right-12 duration-300">
      {/* Align with Main Header */}
      <div className="max-w-7xl mx-auto w-full h-20 px-6 flex items-center justify-between">
        <div className="flex items-center gap-2 font-bold text-xl tracking-tight text-white">
          <span className="w-8 h-8 rounded-lg bg-teal-500 flex items-center justify-center text-black shadow-sm">
            <svg width="20" height="20" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth="2.5">
              <path strokeLinecap="round" strokeLinejoin="round" d="M13 10V3L4 14h7v7l9-11h-7z" />
            </svg>
          </span>
          <span>EZTRACK</span>
        </div>
        <button 
          onClick={onClose} 
          className="p-2 text-zinc-400 hover:text-white bg-white/5 rounded-full outline-none transition-colors"
          aria-label="Close menu"
        >
          <X size={24} />
        </button>
      </div>

      <nav className="flex flex-col gap-6 p-8">
        {type === 'header' && (
          <>
            <Link href="/" className="text-2xl font-bold text-zinc-300 hover:text-white transition-colors flex items-center gap-4" onClick={onClose}>
              <Home size={24} className="text-teal-500" /> Home
            </Link>
            <Link href="/about" className="text-2xl font-bold text-zinc-300 hover:text-white transition-colors flex items-center gap-4" onClick={onClose}>
              <Info size={24} className="text-teal-500" /> About
            </Link>
          </>
        )}

        <div className="h-px bg-white/10 my-4" />

        {isLoggedIn ? (
          <Link 
            href="/webapp" 
            className="text-2xl font-bold text-teal-500 hover:text-teal-400 transition-colors flex items-center gap-4" 
            onClick={onClose}
          >
            <LayoutDashboard size={24} /> Go to Dashboard
          </Link>
        ) : (
          <>
            <Link 
              href="/login" 
              className="text-2xl font-bold text-zinc-300 hover:text-white transition-colors flex items-center gap-4" 
              onClick={onClose}
            >
              <LogIn size={24} className="text-teal-500" /> Log In
            </Link>
            <Link 
              href="/Signup" 
              className="mt-8 px-8 py-4 bg-white text-black text-center font-bold rounded-full hover:bg-zinc-200 transition-all shadow-lg flex items-center justify-center gap-3" 
              onClick={onClose}
            >
              <UserPlus size={20} /> Sign Up
            </Link>
          </>
        )}
      </nav>

      <div className="mt-auto p-10 text-center">
        <p className="text-zinc-500 text-sm font-medium">© 2026 EZTRACK Inc. All rights reserved.</p>
      </div>
    </div>
  );
}
