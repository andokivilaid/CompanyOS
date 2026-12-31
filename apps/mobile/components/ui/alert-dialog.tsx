import { buttonTextVariants, buttonVariants } from '@/components/ui/button';
import { NativeOnlyAnimatedView } from '@/components/ui/native-only-animated-view';
import { TextClassContext } from '@/components/ui/text';
import { cn } from '@/lib/utils/index';
import * as AlertDialogPrimitive from '@rn-primitives/alert-dialog';
import * as React from 'react';
import * as RN from 'react-native';
import { Platform, View, type ViewProps } from 'react-native';
import { KeyboardAvoidingView } from 'react-native-keyboard-controller';
import { FullWindowOverlay } from '@/components/kortix/full-window-overlay';
import { FadeIn, FadeOut, ReduceMotion } from 'react-native-reanimated';

const AlertDialog = AlertDialogPrimitive.Root;

const AlertDialogPortal = AlertDialogPrimitive.Portal;


function AlertDialogOverlay({
  className,
  children,
  ...props
}: Omit<React.ComponentProps<typeof AlertDialogPrimitive.Overlay>, 'asChild'> & {
    children?: React.ReactNode;
  }) {
  const { open, onOpenChange } = AlertDialogPrimitive.useRootContext();

  React.useEffect(() => {
    if (Platform.OS !== 'android' || !open) return;
    const subscription = RN.BackHandler?.addEventListener?.('hardwareBackPress', () => {
      onOpenChange(false);
      return true;
    });
    return () => subscription?.remove();
  }, [open, onOpenChange]);

  return (
    <FullWindowOverlay>
      <AlertDialogPrimitive.Overlay
        className={cn(
          'absolute bottom-0 left-0 right-0 top-0 z-50 flex items-center justify-center bg-black/70 p-2',
          Platform.select({
            web: 'animate-in fade-in-0 fixed',
          }),
          className
        )}
        {...props}
        asChild={Platform.OS !== 'web'}>
        <NativeOnlyAnimatedView
          entering={FadeIn.duration(200).reduceMotion(ReduceMotion.System)}
          exiting={FadeOut.duration(150).reduceMotion(ReduceMotion.System)}
          as="Pressable">
          {Platform.OS === 'web' ? (
            <>{children}</>
          ) : (
            <KeyboardAvoidingView
              behavior="padding"
              style={{ width: '100%', alignItems: 'center', justifyContent: 'center' }}>
              {children}
            </KeyboardAvoidingView>
          )}
        </NativeOnlyAnimatedView>
      </AlertDialogPrimitive.Overlay>
    </FullWindowOverlay>
  );
}

function AlertDialogContent({
  className,
  portalHost,
  ...props
}: React.ComponentProps<typeof AlertDialogPrimitive.Content> & {
    portalHost?: string;
  }) {
  return (
    <AlertDialogPortal hostName={portalHost}>
      <AlertDialogOverlay>
        <AlertDialogPrimitive.Content
          className={cn(
            'bg-popover z-50 flex w-full max-w-[calc(100%-2rem)] flex-col gap-4 rounded-lg p-6 shadow-lg shadow-black/5 sm:max-w-lg',
            Platform.select({
              web: 'animate-in fade-in-0 zoom-in-95 duration-200',
              android: 'rounded-[28px] p-6',
            }),
            className
          )}
          {...props}
        />
      </AlertDialogOverlay>
    </AlertDialogPortal>
  );
}

function AlertDialogHeader({ className, ...props }: ViewProps) {
  return (
    <TextClassContext.Provider value="text-center sm:text-left">
      <View className={cn('flex flex-col gap-2', className)} {...props} />
    </TextClassContext.Provider>
  );
}

/** Android: two equal pills in a row; a label too long for half the row takes its own. */
function AlertDialogFooter({ className, children, ...props }: ViewProps) {
  if (Platform.OS === 'android') {
    return (
      <View className={cn('flex-row flex-wrap gap-2', className)} {...props}>
        {React.Children.map(children, (child) =>
          child ? <View style={{ flexGrow: 1, minWidth: '45%' }}>{child}</View> : null
        )}
      </View>
    );
  }
  return (
    <View
      className={cn('flex flex-col-reverse gap-2 sm:flex-row sm:justify-end', className)}
      {...props}>
      {children}
    </View>
  );
}

function AlertDialogTitle({
  className,
  ...props
}: React.ComponentProps<typeof AlertDialogPrimitive.Title>) {
  return (
    <AlertDialogPrimitive.Title
      className={cn(
        'text-foreground font-roobert-semibold text-lg',
        Platform.select({ web: 'font-semibold' }),
        className
      )}
      {...props}
    />
  );
}

function AlertDialogDescription({
  className,
  ...props
}: React.ComponentProps<typeof AlertDialogPrimitive.Description>) {
  return (
    <AlertDialogPrimitive.Description
      className={cn('text-muted-foreground text-sm', className)}
      {...props}
    />
  );
}

function AlertDialogCancel({
  className,
  asChild,
  ...props
}: React.ComponentProps<typeof AlertDialogPrimitive.Cancel>) {
  // The child `Button` brings its own look; the outline classes merged over it drew a border.
  if (asChild) return <AlertDialogPrimitive.Cancel asChild className={className} {...props} />;
  return (
    <TextClassContext.Provider value={buttonTextVariants({ className, variant: 'outline' })}>
      <AlertDialogPrimitive.Cancel
        className={cn(buttonVariants({ variant: 'outline' }), className)}
        {...props}
      />
    </TextClassContext.Provider>
  );
}

export {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
};
