import type { ComponentProps } from 'react';
import { cn } from '@/lib/utils';
import './button.css';

type ButtonProps = ComponentProps<'button'> & {
  variant?: 'primary' | 'secondary' | 'danger';
};

export function Button({
  className,
  type = 'button',
  variant = 'secondary',
  ...props
}: ButtonProps) {
  return (
    <button
      type={type}
      className={cn('button', className)}
      data-variant={variant}
      {...props}
    />
  );
}
