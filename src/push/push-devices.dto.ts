import { IsIn, IsNotEmpty, IsString, MaxLength } from 'class-validator';
import { PUSH_LANGUAGES, PUSH_PLATFORMS, PushLanguage, PushPlatform } from './push.types';

export class RegisterPushDeviceDto {
  /** The phone's Firebase token. */
  @IsString()
  @IsNotEmpty()
  @MaxLength(4096)
  token!: string;

  @IsIn(PUSH_PLATFORMS)
  platform!: PushPlatform;

  /** The app's language now: pushes are written in it. */
  @IsIn(PUSH_LANGUAGES)
  language!: PushLanguage;
}

export class RemovePushDeviceDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(4096)
  token!: string;
}
