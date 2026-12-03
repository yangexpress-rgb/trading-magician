'use client';

import { useState } from 'react';
import { Segmented } from '@/components/segmented';
import type { PhoneAppearance } from '@/lib/phone-appearance';
import { usePhone } from '@/lib/phone';
import type { TextStyle } from '@/lib/text-style';
import type { Theme } from '@/lib/theme';
import { PhoneAppearancePicker } from './phone-appearance-picker';
import { TextStylePicker } from './text-style-picker';
import { ThemePicker } from './theme-picker';

type Device = 'computer' | 'phone';

/**
 * Appearance for computers and, separately, for phones (N546). Opens on the
 * phone's settings when looked at on a phone.
 */
export function AppearanceSettings({
  theme,
  textStyle,
  phone,
}: {
  theme: Theme;
  textStyle: TextStyle;
  phone: PhoneAppearance;
}) {
  const onPhone = usePhone();
  const [picked, setPicked] = useState<Device | undefined>(undefined);
  const device = picked ?? (onPhone ? 'phone' : 'computer');
  // The latest choices, so switching between Computer and Phone shows them, and
  // the phone's "Same as computer" means the computer's theme as changed here.
  const [computerTheme, setComputerTheme] = useState<Theme>(theme);
  const [computerText, setComputerText] = useState<TextStyle>(textStyle);
  const [phoneNow, setPhoneNow] = useState<PhoneAppearance>(phone);
  return (
    <>
      <Segmented
        label="Settings for"
        value={device}
        phoneFull
        options={[
          { value: 'computer', label: 'Computer' },
          { value: 'phone', label: 'Phone' },
        ]}
        onChange={setPicked}
      />
      {device === 'computer' ? (
        <>
          <ThemePicker theme={computerTheme} onChange={setComputerTheme} />
          <TextStylePicker textStyle={computerText} onChange={setComputerText} />
        </>
      ) : (
        <PhoneAppearancePicker
          phone={phoneNow}
          computerTheme={computerTheme}
          onChange={setPhoneNow}
        />
      )}
    </>
  );
}
