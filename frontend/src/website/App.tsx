"use client";
import React, { useState } from "react";
import { motion } from "motion/react";
import { Circle, Chrome, Github, Eye, EyeOff } from "lucide-react";

export default function App() {
  const [showPassword, setShowPassword] = useState(false);
  const [firstName, setFirstName] = useState("");
  const [lastName, setLastName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");

  const containerVariants = {
    hidden: { opacity: 0 },
    visible: {
      opacity: 1,
      transition: {
        staggerChildren: 0.15,
        delayChildren: 0.2,
      },
    },
  };

  const childVariants = {
    hidden: { opacity: 0, y: 10 },
    visible: {
      opacity: 1,
      y: 0,
      transition: {
        duration: 0.5,
      },
    },
  };

  return (
    <main className="flex min-h-screen w-full bg-black selection:bg-white/30 p-2 transition-all duration-500 lg:h-screen lg:overflow-hidden lg:p-4 font-sans text-white antialiased">
      {/* Left Column (Hero & Background Image) */}
      <div className="hidden lg:flex w-[52%] relative flex-col items-center justify-center px-12 rounded-3xl overflow-hidden shadow-2xl h-full">
        {/* Background Compressed WebP Image (extracted from video) */}
        <img
          src="/assets/auth-hero.webp"
          alt="Authentication Hero"
          className="absolute inset-0 w-full h-full object-cover"
        />

        {/* Hero Content Container — In middle of height */}
        <motion.div
          variants={containerVariants}
          initial="hidden"
          animate="visible"
          className="z-10 w-full max-w-xs space-y-8"
        >
          {/* Heading Block */}
          <motion.div variants={childVariants} className="space-y-2 text-center">
            <h2 className="text-4xl font-medium tracking-tight whitespace-nowrap text-white">
              Welcome to EZTRACK
            </h2>
            <p className="text-white/60 text-sm leading-relaxed px-4">
              Manage admissions, turnstiles, and gym billing seamlessly.
            </p>
          </motion.div>
        </motion.div>
      </div>

      {/* Right Column (Sign Up Form) */}
      <div className="flex-1 flex flex-col items-center justify-center py-12 lg:py-6 px-4 sm:px-12 lg:px-16 xl:px-24 overflow-y-auto lg:overflow-hidden">
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          transition={{ duration: 0.8, ease: "easeOut" }}
          className="w-full max-w-xl space-y-8 lg:space-y-6 sm:space-y-10"
        >
          {/* Header */}
          <div className="space-y-1">
            <h1 className="text-3xl font-medium tracking-tight text-white">
              Create New Profile
            </h1>
            <p className="text-white/40 text-sm">
              Input your basic details to begin the journey.
            </p>
          </div>

          {/* Form Layout */}
          <form onSubmit={(e) => e.preventDefault()} className="space-y-4">
            {/* First Name and Last Name in a 2-column grid */}
            <div className="grid grid-cols-2 gap-4">
              <InputGroup
                label="First Name"
                placeholder="Jane"
                type="text"
                value={firstName}
                onChange={(e: React.ChangeEvent<HTMLInputElement>) => setFirstName(e.target.value)}
              />
              <InputGroup
                label="Last Name"
                placeholder="Doe"
                type="text"
                value={lastName}
                onChange={(e: React.ChangeEvent<HTMLInputElement>) => setLastName(e.target.value)}
              />
            </div>

            {/* Email (full width) */}
            <InputGroup
              label="Email"
              placeholder="jane@example.com"
              type="email"
              value={email}
              onChange={(e: React.ChangeEvent<HTMLInputElement>) => setEmail(e.target.value)}
            />

            {/* Password (full width) with custom Eye toggle */}
            <div className="space-y-1.5">
              <label className="text-sm font-medium text-white block">
                Password
              </label>
              <div className="relative">
                <input
                  type={showPassword ? "text" : "password"}
                  placeholder="••••••••"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  className="bg-brand-gray border-none rounded-xl h-11 px-4 pr-11 text-white placeholder:text-white/20 focus:ring-2 focus:ring-white/20 outline-none w-full transition-all"
                />
                <button
                  type="button"
                  onClick={() => setShowPassword(!showPassword)}
                  className="absolute right-3.5 top-1/2 -translate-y-1/2 text-white/40 hover:text-white transition-colors cursor-pointer"
                  aria-label={showPassword ? "Hide password" : "Show password"}
                >
                  {showPassword ? <EyeOff size={18} /> : <Eye size={18} />}
                </button>
              </div>
              <p className="text-xs text-white/40 pt-0.5">
                Requires at least 8 symbols.
              </p>
            </div>

            {/* Submit Button */}
            <button
              type="submit"
              className="w-full h-14 bg-white text-black font-semibold rounded-xl hover:bg-white/90 active:scale-[0.98] mt-4 flex items-center justify-center transition-all cursor-pointer"
            >
              Create Account
            </button>
          </form>

          {/* Footer Link */}
          <div className="text-center text-sm text-white/60">
            <span>Member of the team? </span>
            <a href="/login" className="text-white font-medium hover:underline">
              Log in
            </a>
          </div>
        </motion.div>
      </div>
    </main>
  );
}

/* ==========================================================================
   Reusable Components
   ========================================================================== */

interface StepItemProps {
  number: number;
  text: string;
  active?: boolean;
}

export function StepItem({ number, text, active }: StepItemProps) {
  return (
    <div
      className={`flex items-center gap-3.5 px-4 py-3 rounded-2xl transition-all ${
        active
          ? "bg-white text-black border border-white"
          : "bg-brand-gray text-white border-none"
      }`}
    >
      <div
        className={`w-6 h-6 rounded-full flex items-center justify-center text-xs font-semibold shrink-0 ${
          active ? "bg-black text-white" : "bg-white/10 text-white/40"
        }`}
      >
        {number}
      </div>
      <span className="text-sm font-medium tracking-tight">{text}</span>
    </div>
  );
}

interface SocialButtonProps {
  icon: React.ComponentType<{ size?: number; className?: string }>;
  label: string;
  onClick?: () => void;
}

export function SocialButton({ icon: Icon, label, onClick }: SocialButtonProps) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="flex items-center justify-center gap-2.5 h-12 w-full bg-black border border-white/10 rounded-xl hover:bg-white/5 text-sm font-medium text-white transition-all cursor-pointer"
    >
      <Icon size={18} className="text-white" />
      <span>{label}</span>
    </button>
  );
}

interface InputGroupProps {
  label: string;
  placeholder: string;
  type: string;
  value?: string;
  onChange?: (e: React.ChangeEvent<HTMLInputElement>) => void;
  required?: boolean;
}

export function InputGroup({
  label,
  placeholder,
  type,
  value,
  onChange,
  required,
}: InputGroupProps) {
  return (
    <div className="space-y-1.5 w-full">
      <label className="text-sm font-medium text-white block">
        {label}
      </label>
      <input
        type={type}
        placeholder={placeholder}
        value={value}
        onChange={onChange}
        required={required}
        className="bg-brand-gray border-none rounded-xl h-11 px-4 text-white placeholder:text-white/20 focus:ring-2 focus:ring-white/20 outline-none w-full transition-all"
      />
    </div>
  );
}
