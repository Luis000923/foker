<?php

namespace App\Models;

use Illuminate\Database\Eloquent\Model;

/** Reads the existing `users` table, which has no timestamps. */
class User extends Model
{
    public $timestamps = false;

    protected $guarded = ['id'];
}
