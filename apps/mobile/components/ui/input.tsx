import { cn } from '@/lib/utils/index';
import { SheetRawTextInput, useInSheet } from '@/components/kortix/sheet-parts';
import { cssInterop } from 'nativewind';
import { Platform, TextInput, type TextInputInstance } from 'react-native';

// NativeWind patches only React Native's `TextInput`; give the sheet input the
// same className → style mapping so `Input` looks identical in and out of a sheet.
cssInterop(SheetRawTextInput, {
  className: { target: 'style', nativeStyleToProp: { textAlign: true } },
});

/**
 * Inside a sheet the field renders `SheetRawTextInput`: in a gorhom sheet that
 * is `BottomSheetTextInput` (gorhom lifts the sheet above the keyboard only for
 * a focused input it registered, so a plain `TextInput` there stays under the
 * keyboard), in a native sheet React Native's `TextInput`. Outside a sheet
 * `BottomSheetTextInput` throws, so the plain `TextInput` renders.
 */
function Input({ className, ...props }: React.ComponentProps<typeof TextInput> & React.RefAttributes<TextInputInstance>) {
  const inSheet = useInSheet();
  const Field = (inSheet ? SheetRawTextInput : TextInput) as typeof TextInput;
  return (
    <Field
      className={cn(
        'bg-secondary text-foreground font-roobert flex h-11 w-full min-w-0 flex-row items-center rounded-xl px-3.5 py-1 text-base leading-5 sm:h-10',
        props.editable === false &&
        cn(
          'opacity-50',
          Platform.select({ web: 'disabled:pointer-events-none disabled:cursor-not-allowed' })
        ),
        Platform.select({
          web: cn(
            'placeholder:text-muted-foreground selection:bg-primary selection:text-primary-foreground outline-none transition-[color,box-shadow] md:text-sm',
            'focus-visible:border-ring focus-visible:ring-ring/50 focus-visible:ring-[3px]',
            'aria-invalid:ring-destructive/20 dark:aria-invalid:ring-destructive/40 aria-invalid:border-destructive'
          ),
          ios: 'placeholder:text-muted-foreground',
          // 48dp, the Material touch height.
          android: 'placeholder:text-muted-foreground h-12 rounded-2xl px-4',
        }),
        className
      )}
      {...props}
    />
  );
}

export { Input };
