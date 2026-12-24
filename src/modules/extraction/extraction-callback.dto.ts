import { IsBoolean, IsIn, IsNumber, IsOptional, IsString, MaxLength, ValidateNested } from 'class-validator';
import { Type } from 'class-transformer';

class ExtractionResultDto {
  @IsBoolean()
  success: boolean;

  @IsOptional() @IsString() @MaxLength(1000) name?: string;
  @IsOptional() @IsNumber() price?: number;
  @IsOptional() @IsString() @MaxLength(5000) imageUrl?: string;
  @IsOptional() @IsString() @MaxLength(10) currency?: string;
  @IsOptional() @IsString() @MaxLength(5000) error?: string;
}

export class CallbackDto {
  @IsString()
  jobId: string;

  // Existing workers send this terminal marker; persistence uses result.success.
  @IsOptional()
  @IsIn(['complete', 'error'])
  status?: 'complete' | 'error';

  @ValidateNested()
  @Type(() => ExtractionResultDto)
  result: ExtractionResultDto;
}
