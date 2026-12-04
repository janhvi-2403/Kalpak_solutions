'use client';

import React, { useState, useEffect, useId } from 'react';
import {
  getSupportedCountries,
  normalizePhoneNumber,
  CountryCallingCodeOption,
  CountryCode,
} from '@kalpak/validation';
import { ChevronDown } from 'lucide-react';

export interface PhoneInputProps {
  id?: string;
  label?: string;
  value?: string;
  error?: string;
  helperText?: string;
  placeholder?: string;
  defaultCountry?: CountryCode;
  onChange: (e164Phone: string, rawInput?: string) => void;
  required?: boolean;
}

export function PhoneInput({
  id: customId,
  label = 'Phone Number (Optional)',
  value = '',
  error,
  helperText,
  placeholder = 'Enter phone number',
  defaultCountry = 'IN',
  onChange,
  required = false,
}: PhoneInputProps) {
  const generatedId = useId();
  const id = customId || generatedId;

  const [countries, setCountries] = useState<CountryCallingCodeOption[]>([]);
  const [selectedCountryCode, setSelectedCountryCode] = useState<CountryCode>(defaultCountry);
  const [nationalNumber, setNationalNumber] = useState('');
  const [validationError, setValidationError] = useState<string | null>(null);


  useEffect(() => {
    setCountries(getSupportedCountries());
  }, []);

  // When value changes from parent (e.g. existing record with E.164 format), parse and update local state
  useEffect(() => {
    if (value) {
      const parsed = normalizePhoneNumber(value, selectedCountryCode);
      if (parsed.country && parsed.country !== selectedCountryCode) {
        setSelectedCountryCode(parsed.country);
      }
      if (parsed.nationalNumber) {
        setNationalNumber(parsed.nationalNumber);
      } else {
        setNationalNumber(value);
      }
    } else {
      setNationalNumber('');
    }
  }, [value]);

  // Current selected country metadata
  const selectedCountry =
    countries.find((c) => c.code === selectedCountryCode) ||
    countries.find((c) => c.code === 'IN') || {
      code: 'IN' as CountryCode,
      name: 'India',
      dialCode: '+91',
      flag: '🇮🇳',
    };

  // Country list in alphabetical order for the dropdown (India first)
  const sortedCountries = [...countries].sort((a, b) =>
    a.code === 'IN' ? -1 : b.code === 'IN' ? 1 : a.name.localeCompare(b.name),
  );

  // Handle phone number input changes
  const handlePhoneChange = (inputVal: string, country = selectedCountryCode) => {
    setNationalNumber(inputVal);

    if (!inputVal.trim()) {
      setValidationError(null);
      onChange('');
      return;
    }

    const parsed = normalizePhoneNumber(inputVal.trim(), country);
    if (parsed.isValid && parsed.e164) {
      setValidationError(null);
      onChange(parsed.e164, inputVal);
    } else {
      setValidationError(parsed.error || 'Please enter a valid phone number');
      // Pass the best-effort string or formatted partial so parent keeps current typing
      onChange(inputVal.trim().startsWith('+') ? inputVal.trim() : `${selectedCountry.dialCode}${inputVal.trim()}`, inputVal);
    }
  };

  const handleCountrySelect = (code: CountryCode) => {
    setSelectedCountryCode(code);
    if (nationalNumber) {
      handlePhoneChange(nationalNumber, code);
    }
  };

  const displayError = error || validationError;

  const boxBorder = displayError
    ? 'border-red-300 focus:border-red-500 focus:ring-red-200'
    : 'border-slate-300 focus:border-orange-500 focus:ring-orange-100';

  return (
    <div className="w-full">
      {label && (
        <label htmlFor={`${id}-phone`} className="block text-sm font-medium text-slate-700 mb-1.5">
          {label} {required && <span className="text-red-500">*</span>}
        </label>
      )}

      <div className="flex gap-2">
        {/* Country code: shows the flag and code; the browser's own list opens on click */}
        <div
          className={`relative shrink-0 rounded-lg border bg-white focus-within:ring-2 ${
            displayError ? 'border-red-300 focus-within:ring-red-200' : 'border-slate-300 focus-within:border-orange-500 focus-within:ring-orange-100'
          }`}
        >
          <div className="pointer-events-none flex h-full items-center gap-1.5 px-3 py-2.5 text-sm text-slate-900" aria-hidden="true">
            <span className="text-base leading-none">{selectedCountry.flag}</span>
            <span className="font-semibold">{selectedCountry.dialCode}</span>
            <ChevronDown className="h-3.5 w-3.5 text-slate-400" />
          </div>
          <select
            id={`${id}-country`}
            value={selectedCountryCode}
            onChange={(e) => handleCountrySelect(e.target.value as CountryCode)}
            aria-label={`Country code. Current: ${selectedCountry.name} (${selectedCountry.dialCode})`}
            className="absolute inset-0 h-full w-full cursor-pointer opacity-0"
          >
            {sortedCountries.map((c) => (
              <option key={c.code} value={c.code}>
                {c.name} ({c.dialCode})
              </option>
            ))}
          </select>
        </div>

        {/* Phone number: same look as the other text fields */}
        <input
          type="tel"
          id={`${id}-phone`}
          value={nationalNumber}
          onChange={(e) => handlePhoneChange(e.target.value)}
          placeholder={placeholder}
          required={required}
          className={`w-full min-w-0 px-3.5 py-2.5 bg-white border rounded-lg text-sm text-slate-900 transition-colors placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-offset-0 disabled:bg-slate-50 ${boxBorder}`}
        />
      </div>

      {displayError ? (
        <p className="mt-1.5 text-xs text-red-600 font-medium">{displayError}</p>
      ) : helperText ? (
        <p className="mt-1.5 text-xs text-slate-500">{helperText}</p>
      ) : null}
    </div>
  );
}
